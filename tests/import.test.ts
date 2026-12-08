import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { readCodexSessions } from "../src/codex-import.ts";
import { loadConfig } from "../src/config.ts";
import { ensureDaemon, stopDaemon } from "../src/daemon-client.ts";
import { normalizeHookEvent } from "../src/events.ts";
import { importSessions, type ImportOptions, type ImportProgress } from "../src/import.ts";
import { publishInboxEvent } from "../src/inbox.ts";
import { assertCliOk, readJsonl, runCli, runMcp, tempHome } from "./helpers.ts";

const fixtures = (name: string) => path.resolve("tests/fixtures", name);

test("imports supported exported sessions idempotently without changing sources", async (t) => {
  const config = loadConfig({ home: tempHome("agent-lcm-import-sources-") });
  t.after(() => stopDaemon(config));
  await ensureDaemon(config);
  const sources: Array<{ options: ImportOptions; paths: string[] }> = [
    { options: { harness: "codex", paths: [fixtures("import/codex")], config }, paths: [fixtures("import/codex/session.jsonl")] },
    { options: { harness: "copilot", paths: [fixtures("import/copilot")], config }, paths: [fixtures("import/copilot/events.jsonl")] },
    { options: { harness: "kiro", paths: [fixtures("import/kiro")], config }, paths: [fixtures("import/kiro/session.jsonl"), fixtures("import/kiro/session.json")] },
    { options: { harness: "vscode", paths: [fixtures("import/vscode/chat.json")], config }, paths: [fixtures("import/vscode/chat.json")] },
    { options: { harness: "cursor", paths: [fixtures("import/cursor/chat.md")], config }, paths: [fixtures("import/cursor/chat.md")] },
    { options: { harness: "claude", paths: [fixtures("import/claude/projects")], config }, paths: [fixtures("import/claude/projects/example-project/11111111-1111-4111-8111-111111111111.jsonl")] },
  ];

  for (const source of sources) {
    const before = source.paths.map((file) => fs.readFileSync(file));
    const first = await importSessions(source.options);
    const second = await importSessions(source.options);
    assert.ok(first.events_imported > 0, source.options.harness);
    assert.deepEqual(Object.keys(first).sort(), ["events_imported", "events_skipped_duplicate", "failures", "needs_export", "records_rejected", "sessions_imported", "sessions_scanned"]);
    assert.equal(second.events_imported, 0, source.options.harness);
    assert.equal(second.events_skipped_duplicate, first.events_imported, source.options.harness);
    assert.deepEqual(source.paths.map((file) => fs.readFileSync(file)), before, source.options.harness);
  }

  const events = readJsonl(config.rawLogPath) as Array<{ session_id: string; event_id: string }>;
  assert.ok(events.length > 0);
  assert.ok(events.every((event) => /^(codex|copilot|kiro|vscode|cursor|claude):/u.test(event.session_id)));
  assert.equal(new Set(events.map((event) => event.event_id)).size, events.length);
});

test("imports Claude Code visible conversation and completed tools while ignoring private metadata", async (t) => {
  // Given
  const source = fixtures("import/claude/projects/example-project/11111111-1111-4111-8111-111111111111.jsonl");
  const before = fs.readFileSync(source);
  const config = loadConfig({ home: tempHome("agent-lcm-import-claude-") });
  t.after(() => stopDaemon(config));
  await ensureDaemon(config);

  // When
  const first = await importSessions({ harness: "claude", paths: [source], config });
  const second = await importSessions({ harness: "claude", paths: [source], config });

  // Then
  assert.equal(first.sessions_imported, 1);
  assert.equal(first.events_imported, 4);
  assert.equal(first.records_rejected, 1);
  assert.equal(first.failures.length, 1);
  assert.equal(second.events_imported, 0);
  assert.equal(second.events_skipped_duplicate, 4);
  assert.deepEqual(fs.readFileSync(source), before);
  const events = readJsonl(config.rawLogPath).filter(isRecord);
  assert.deepEqual(events.map((event) => event.hook_event), ["UserPromptSubmit", "Stop", "PostToolUse", "Stop"]);
  assert.ok(events.every((event) => event.session_id === "claude:11111111-1111-4111-8111-111111111111"));
  const payloads = events.map((event) => event.payload).filter(isRecord);
  assert.equal(payloads[0]?.prompt, "Explain the parser");
  assert.equal(payloads[1]?.last_assistant_message, "Visible answer");
  assert.equal(payloads[2]?.tool_name, "Read");
  assert.deepEqual(payloads[2]?.tool_input, { file_path: "/tmp/example.ts" });
  assert.equal(payloads[2]?.tool_response, "file contents");
  assert.equal(payloads[3]?.last_assistant_message, "After malformed record");
  assert.doesNotMatch(JSON.stringify(events), /SYSTEM_SENTINEL|META_SENTINEL|THINKING_SENTINEL|THINKING_ONLY_SENTINEL|ORPHAN_SENTINEL|SIDECHAIN_SENTINEL/u);
});

test("imports Codex rollouts whose filename ends with the session UUID", async (t) => {
  const config = loadConfig({ home: tempHome("agent-lcm-import-codex-rollout-") });
  t.after(() => stopDaemon(config));
  await ensureDaemon(config);

  const report = await importSessions({
    harness: "codex",
    paths: [fixtures("import/codex/rollout-2026-08-01T10-00-00-12345678-1234-4234-8234-123456789abc.jsonl")],
    config,
  });

  assert.equal(report.sessions_imported, 1);
  assert.ok(report.events_imported > 0);
});

test("keeps valid sessions when one source file is malformed", async (t) => {
  const source = tempHome("agent-lcm-import-partial-");
  const malformed = path.join(source, "bad", "events.jsonl");
  fs.mkdirSync(path.dirname(malformed), { recursive: true });
  fs.mkdirSync(path.join(source, "valid"), { recursive: true });
  fs.writeFileSync(malformed, `{bad json}\n${fs.readFileSync(fixtures("import/copilot/events.jsonl"), "utf8")}`);
  fs.copyFileSync(fixtures("import/copilot/events.jsonl"), path.join(source, "valid", "events.jsonl"));
  const config = loadConfig({ home: tempHome("agent-lcm-import-partial-home-") });
  t.after(() => stopDaemon(config));
  await ensureDaemon(config);

  const report = await importSessions({ harness: "copilot", paths: [source], config });

  assert.ok(report.events_imported > 0);
  assert.equal(report.failures.length, 1);
  assert.equal(report.records_rejected, 1);
  assert.equal(report.failures[0]?.source, malformed);
});

test("all discovers local Codex, Copilot, Kiro, and Claude homes", async (t) => {
  const root = tempHome("agent-lcm-import-homes-");
  const codex = path.join(root, "codex");
  const copilot = path.join(root, "copilot");
  const kiro = path.join(root, "kiro");
  const claude = path.join(root, ".claude");
  fs.mkdirSync(path.join(codex, "sessions"), { recursive: true });
  fs.mkdirSync(path.join(copilot, "session-state", "one"), { recursive: true });
  fs.mkdirSync(path.join(kiro, "sessions", "cli"), { recursive: true });
  fs.mkdirSync(path.join(claude, "projects", "example-project"), { recursive: true });
  fs.copyFileSync(
    fixtures("import/codex/rollout-2026-08-01T10-00-00-12345678-1234-4234-8234-123456789abc.jsonl"),
    path.join(codex, "sessions", "rollout-2026-08-01T10-00-00-12345678-1234-4234-8234-123456789abc.jsonl"),
  );
  fs.copyFileSync(fixtures("import/copilot/events.jsonl"), path.join(copilot, "session-state", "one", "events.jsonl"));
  fs.copyFileSync(fixtures("import/kiro/session.jsonl"), path.join(kiro, "sessions", "cli", "session.jsonl"));
  fs.copyFileSync(
    fixtures("import/claude/projects/example-project/11111111-1111-4111-8111-111111111111.jsonl"),
    path.join(claude, "projects", "example-project", "11111111-1111-4111-8111-111111111111.jsonl"),
  );
  const config = loadConfig({ home: tempHome("agent-lcm-import-all-home-") });
  t.after(() => stopDaemon(config));
  await ensureDaemon(config);
  const progress: ImportProgress[] = [];

  const report = await importSessions({ all: true, config, paths: [root], onProgress: (event) => progress.push(event) });

  assert.ok(report.events_imported >= 3);
  assert.deepEqual(report.needs_export, ["cursor", "vscode"]);
  assert.deepEqual(progress[0], {
    phase: "scan",
    totalSessions: 4,
    harnesses: [
      { harness: "codex", sessions: 1 },
      { harness: "copilot", sessions: 1 },
      { harness: "kiro", sessions: 1 },
      { harness: "claude", sessions: 1 },
    ],
  });
  assert.deepEqual(
    progress.flatMap((event) => event.phase === "harness_start" || event.phase === "harness_complete"
      ? [`${event.harness}:${event.phase}:${event.sessionsCompleted}/${event.sessionsTotal}`]
      : []),
    [
      "codex:harness_start:0/1",
      "codex:harness_complete:1/1",
      "copilot:harness_start:0/1",
      "copilot:harness_complete:1/1",
      "kiro:harness_start:0/1",
      "kiro:harness_complete:1/1",
      "claude:harness_start:0/1",
      "claude:harness_complete:1/1",
    ],
  );
  assert.deepEqual(
    progress.flatMap((event) => event.phase === "session" ? [event.sessionsCompletedTotal] : []),
    [1, 2, 3, 4],
  );
  const cli = runCli(["import", "--all", root, "--dry-run", "--json"], {
    env: { AGENT_LCM_HOME: tempHome("agent-lcm-import-all-cli-home-") },
  });
  assertCliOk(cli);
  assert.equal(JSON.parse(cli.stdout).sessions_scanned, 4);
  assert.match(cli.stderr, /4 sessions across 4 harnesses/u);
});

test("dry-run progress reports zero discovered sessions without starting the daemon", async () => {
  const progress: ImportProgress[] = [];
  const config = loadConfig({ home: tempHome("agent-lcm-import-empty-progress-") });

  const report = await importSessions({
    harness: "copilot",
    paths: [path.join(config.home, "missing")],
    config,
    dryRun: true,
    onProgress: (event) => progress.push(event),
  });

  assert.equal(report.sessions_scanned, 0);
  assert.equal(report.failures.length, 1);
  assert.deepEqual(progress.map((event) => event.phase), ["scan", "harness_start", "harness_complete"]);
  assert.equal(progress.every((event) => event.phase === "scan" || event.sessionsTotal === 0), true);
});

test("imports VS Code OTLP debug exports and Kiro ACP session events", async (t) => {
  const config = loadConfig({ home: tempHome("agent-lcm-import-debug-home-") });
  t.after(() => stopDaemon(config));
  await ensureDaemon(config);

  const vscode = await importSessions({ harness: "vscode", paths: [fixtures("import/vscode/otlp.json")], config });
  const kiro = await importSessions({ harness: "kiro", paths: [fixtures("import/kiro/session.jsonl")], config });

  assert.equal(vscode.events_imported, 3);
  assert.equal(kiro.events_imported, 3);
});

test("CLI imports one selected harness", () => {
  const home = tempHome("agent-lcm-import-cli-");
  const result = runCli(["import", "--harness", "copilot", fixtures("import/copilot"), "--json"], {
    env: { AGENT_LCM_HOME: home },
  });

  assertCliOk(result);
  assert.equal(JSON.parse(result.stdout).events_imported, 2);
});

test("CLI imports selected Claude Code sessions", () => {
  const home = tempHome("agent-lcm-import-claude-cli-");
  const result = runCli(["import", "--harness", "claude", fixtures("import/claude/projects"), "--json"], {
    env: { AGENT_LCM_HOME: home },
  });

  assertCliOk(result);
  assert.equal(JSON.parse(result.stdout).events_imported, 4);
});

test("CLI reports progress while importing without corrupting JSON stdout", () => {
  const home = tempHome("agent-lcm-import-cli-progress-");
  const result = runCli(["import", "--harness", "copilot", fixtures("import/copilot"), "--json"], {
    env: { AGENT_LCM_HOME: home },
  });

  assertCliOk(result);
  assert.equal(JSON.parse(result.stdout).events_imported, 2);
  assert.match(result.stderr, /agent-lcm import: 1 session across 1 harness/u);
  assert.match(result.stderr, /copilot.*sessions 1\/1/u);
  assert.match(result.stderr, /elapsed=/u);
  assert.match(result.stderr, /imported=2/u);
});

test("bulk import bypasses per-event inbox publication and remains idempotent", async (t) => {
  const source = path.join(tempHome("agent-lcm-import-bulk-source-"), "session.jsonl");
  writeCodexSession(source, "bulk-import", 2_000, "user");
  const before = fs.readFileSync(source);
  const config = loadConfig({ home: tempHome("agent-lcm-import-bulk-home-") });
  t.after(() => stopDaemon(config));
  const originalLinkSync = fs.linkSync;
  let inboxPublications = 0;
  fs.linkSync = ((existingPath: fs.PathLike, newPath: fs.PathLike) => {
    if (path.dirname(String(newPath)) === config.inboxDir) inboxPublications += 1;
    return originalLinkSync(existingPath, newPath);
  }) as typeof fs.linkSync;

  try {
    const first = await importSessions({ harness: "codex", paths: [source], config });
    const second = await importSessions({ harness: "codex", paths: [source], config });

    assert.equal(first.events_imported, 2_001);
    assert.equal(second.events_imported, 0);
    assert.equal(second.events_skipped_duplicate, first.events_imported);
    assert.equal(inboxPublications, 0);
    const stored = readJsonl(config.rawLogPath) as Array<{ event_id: string }>;
    assert.equal(new Set(stored.map((event) => event.event_id)).size, first.events_imported);
    assert.deepEqual(fs.readFileSync(source), before);
  } finally {
    fs.linkSync = originalLinkSync;
  }
});

test("bulk import rebuilds each touched session summary once", async (t) => {
  const config = loadConfig({ home: tempHome("agent-lcm-import-summary-home-") });
  t.after(() => stopDaemon(config));
  await importSessions({ harness: "codex", paths: [fixtures("import/codex/session.jsonl")], config });
  const audit = new DatabaseSync(config.indexPath);
  try {
    audit.exec(`
      CREATE TABLE import_summary_audit (session_id TEXT NOT NULL);
      CREATE TRIGGER import_summary_insert AFTER INSERT ON session_summaries BEGIN
        INSERT INTO import_summary_audit (session_id) VALUES (NEW.session_id);
      END;
      CREATE TRIGGER import_summary_update AFTER UPDATE ON session_summaries BEGIN
        INSERT INTO import_summary_audit (session_id) VALUES (NEW.session_id);
      END;
    `);
  } finally {
    audit.close();
  }
  const source = path.join(tempHome("agent-lcm-import-summary-source-"), "session.jsonl");
  writeCodexSession(source, "summary-import", 8, "assistant");

  const report = await importSessions({ harness: "codex", paths: [source], config });
  const result = new DatabaseSync(config.indexPath, { readOnly: true });
  try {
    const row = result.prepare("SELECT COUNT(*) AS count FROM import_summary_audit WHERE session_id = ?1").get("codex:summary-import") as { count: number };
    assert.equal(report.events_imported, 9);
    assert.equal(row.count, 1);
  } finally {
    result.close();
  }
});

test("reports only this import when draining a shared inbox", async (t) => {
  const config = loadConfig({ home: tempHome("agent-lcm-import-shared-inbox-") });
  t.after(() => stopDaemon(config));
  await ensureDaemon(config);
  publishInboxEvent(config, normalizeHookEvent({
    hookEvent: "UserPromptSubmit",
    rawInput: JSON.stringify({ session_id: "other", cwd: "/tmp/other", prompt: "other queued event" }),
    env: {},
  }));

  const report = await importSessions({ harness: "copilot", paths: [fixtures("import/copilot")], config });

  assert.equal(report.events_imported, 2);
  assert.equal(report.events_skipped_duplicate, 0);
  assert.equal(readJsonl(config.rawLogPath).length, 3);
});

test("CLI requires exactly one import selector", () => {
  const result = runCli(["import", "--all", "--harness", "copilot", "--json"], {
    env: { AGENT_LCM_HOME: tempHome("agent-lcm-import-cli-selector-") },
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /exactly one/u);
});

test("imports searchable sanitized tool-result overflow through the CLI", async (t) => {
  for (const harness of ["codex", "claude", "copilot", "vscode", "kiro"] as const) {
    await t.test(harness, (t) => {
      const directory = tempHome("agent-lcm-tool-overflow-");
      t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
      const home = path.join(directory, "lcm");
      fs.mkdirSync(home);
      const env = { AGENT_LCM_HOME: home };
      const marker = "searchableimporttailbeacon";
      const secret = "synthetic-credential-for-import-test";
      const toolResult = `${"synthetic tool output ".repeat(harness === "kiro" ? 220_000 : 30_000)}${marker} token=${secret}`;
      const source = writeToolResultFixture(directory, harness, toolResult);
      const original = fs.readFileSync(source, "utf8");
      const args = ["import", "--harness", harness, source, "--json"];
      const dryRun = runCli([...args, "--dry-run"], { env });
      assertCliOk(dryRun);
      assert.equal(JSON.parse(dryRun.stdout).sessions_imported, 1);
      assert.deepEqual(fs.readdirSync(home), []);

      const first = runCli(args, { env });
      assertCliOk(first);
      const report = JSON.parse(first.stdout);
      assert.deepEqual(report.failures, []);
      assert.equal(report.events_imported, harness === "codex" ? 2 : 1);
      const [match, ...remaining] = searchImportedOverflow(marker, env);
      assert.ok(match, "the tail of the imported tool result should be searchable");
      assert.deepEqual(remaining, []);
      assert.equal(match.harness, harness);
      assert.equal(match.session_id, `${harness}:tool-overflow`);
      assert.match(match.snippet, /searchableimporttailbeacon token=\[REDACTED:secret\]/u);
      assert.doesNotMatch(match.snippet, /synthetic-credential-for-import-test/u);
      assert.equal(fs.readFileSync(source, "utf8"), original);

      if (harness === "codex") {
        const overflowDir = path.join(home, "overflow");
        const files = fs.readdirSync(overflowDir);
        assert.equal(files.length, 1);
        const overflowFile = path.join(overflowDir, files[0]);
        const blob = fs.readFileSync(overflowFile);
        assert.equal(blob.includes(secret), false);
        fs.writeFileSync(overflowFile, Buffer.alloc(blob.length, "x"));
        assert.deepEqual(searchImportedOverflow(marker, env), []);
        const retry = runCli(args, { env });
        assertCliOk(retry);
        assert.equal(JSON.parse(retry.stdout).events_imported, 0);
        assert.equal(JSON.parse(retry.stdout).events_skipped_duplicate, report.events_imported);
        assert.deepEqual(fs.readdirSync(overflowDir), files);
        assert.deepEqual(searchImportedOverflow(marker, env), [match]);
      }
    });
  }
});

test("a historical event imported before overflow support keeps its ID on reimport", async (t) => {
  const directory = tempHome("agent-lcm-legacy-overflow-");
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const config = loadConfig({ home: path.join(directory, "lcm") });
  fs.mkdirSync(config.home);
  const source = writeToolResultFixture(directory, "codex", "synthetic result ".repeat(4_500));
  const events: string[] = [];
  await readCodexSessions(source, ({ event }) => {
    assert.equal(event.payload.overflow_ref, undefined);
    events.push(JSON.stringify(event));
  });
  assert.equal(events.length, 2);
  fs.writeFileSync(config.rawLogPath, `${events.join("\n")}\n`);

  const result = runCli(["import", "--harness", "codex", source, "--json"], {
    env: { AGENT_LCM_HOME: config.home },
  });
  assertCliOk(result);
  assert.equal(JSON.parse(result.stdout).events_imported, 0);
  assert.equal(JSON.parse(result.stdout).events_skipped_duplicate, 2);
  assert.equal(fs.existsSync(config.overflowDir), false);
});

function searchImportedOverflow(marker: string, env: NodeJS.ProcessEnv):
  Array<{ harness: string; session_id: string; snippet: string }> {
  const [response] = runMcp([{
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "lcm_grep", arguments: { query: marker, contentScope: "overflow" } },
  }], env);
  return response.result.structuredContent.overflow_matches;
}

function writeToolResultFixture(
  directory: string,
  harness: "codex" | "claude" | "copilot" | "vscode" | "kiro",
  result: string,
): string {
  const timestamp = "2026-08-01T10:00:00.000Z";
  const sessionId = "tool-overflow";
  const callId = "tool-call";
  const toolName = "Read";
  const sources = {
    codex: {
      file: "rollout.jsonl",
      rows: [
        { timestamp, type: "session_meta", payload: { id: sessionId, cwd: "/tmp/tool-overflow" } },
        { timestamp, type: "response_item", payload: { type: "function_call_output", call_id: callId, output: result } },
      ],
    },
    claude: {
      file: "claude.jsonl",
      rows: [
        { timestamp, sessionId, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: callId, name: toolName }] } },
        { timestamp, sessionId, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: result }] } },
      ],
    },
    copilot: {
      file: "events.jsonl",
      rows: [{ timestamp, sessionId, type: "postToolUse", tool_name: toolName, tool_response: result }],
    },
    vscode: {
      file: "otlp.json",
      rows: [{ resourceSpans: [{ scopeSpans: [{ spans: [{
        name: "execute_tool Read",
        startTimeUnixNano: "1785578584000000000",
        attributes: [
          { key: "gen_ai.conversation.id", value: { stringValue: sessionId } },
          { key: "gen_ai.tool.name", value: { stringValue: toolName } },
          { key: "gen_ai.tool.result", value: { stringValue: result } },
        ],
      }] }] }] }],
    },
    kiro: {
      file: "kiro.jsonl",
      rows: [{
        method: "session/notification",
        params: { sessionId, update: { sessionUpdate: "ToolCallUpdate", toolCallId: callId, title: toolName, result } },
      }],
    },
  };
  const { file, rows } = sources[harness];
  const source = path.join(directory, file);
  fs.writeFileSync(source, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  return source;
}

function writeCodexSession(file: string, sessionId: string, messageCount: number, role: "user" | "assistant"): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const records = [JSON.stringify({
    timestamp: "2026-08-01T10:00:00.000Z",
    type: "session_meta",
    payload: { id: sessionId, cwd: "/tmp/import-bulk" },
  })];
  for (let index = 0; index < messageCount; index += 1) {
    records.push(JSON.stringify({
      timestamp: new Date(Date.UTC(2026, 7, 1, 10, 0, index + 1)).toISOString(),
      type: "response_item",
      payload: {
        type: "message",
        role,
        content: [{ type: role === "user" ? "input_text" : "output_text", text: `bulk import ${index}` }],
      },
    }));
  }
  fs.writeFileSync(file, `${records.join("\n")}\n`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
