import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { codexRecordToEvent, rolloutSessionIdFromFile } from "./codex-record.js";
import { harnessSessionId } from "./events.js";
export function defaultCodexSessionsPath() {
    return path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
}
export async function readCodexSessions(source, onRecord, overflowLimits) {
    const report = { files_scanned: 0, records_read: 0, records_skipped: 0, errors: [] };
    const files = listJsonlFiles(path.resolve(source));
    if (files.length === 0)
        report.errors.push({ file: path.resolve(source), message: `No JSONL session files found at ${source}` });
    for (const file of files) {
        report.files_scanned += 1;
        await readCodexSessionFile(file, report, onRecord, overflowLimits);
    }
    return report;
}
async function readCodexSessionFile(file, report, onRecord, overflowLimits) {
    const state = { overflowLimits };
    const rolloutSessionId = rolloutSessionIdFromFile(file);
    const input = fs.createReadStream(file, { encoding: "utf8" });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    let lineNumber = 0;
    try {
        for await (const line of lines) {
            lineNumber += 1;
            if (line.trim().length === 0)
                continue;
            report.records_read += 1;
            let imported;
            try {
                const parsed = JSON.parse(line);
                if (!isRecord(parsed))
                    throw new Error("record is not an object");
                imported = codexRecordToEvent(parsed, file, state);
            }
            catch (error) {
                report.records_skipped += 1;
                report.errors.push({ file, line: lineNumber, message: error instanceof Error ? error.message : String(error) });
                continue;
            }
            if (!imported || (rolloutSessionId && imported.event.session_id !== harnessSessionId("codex", rolloutSessionId))) {
                report.records_skipped += 1;
                continue;
            }
            const delivery = onRecord({ file, line: lineNumber, ...imported });
            if (delivery) {
                lines.pause();
                await delivery;
                lines.resume();
            }
        }
    }
    catch (error) {
        if (!input.errored)
            throw error;
        report.records_skipped += 1;
        report.errors.push({
            file,
            message: error instanceof Error ? error.message : String(error),
        });
    }
    finally {
        lines.close();
        input.destroy();
    }
}
export function listJsonlFiles(source) {
    if (!fs.existsSync(source))
        return [];
    const stat = fs.statSync(source);
    if (stat.isFile())
        return source.endsWith(".jsonl") ? [source] : [];
    const result = [];
    const stack = [source];
    while (stack.length > 0) {
        const current = stack.pop();
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const fullPath = path.join(current, entry.name);
            if (entry.isDirectory())
                stack.push(fullPath);
            if (entry.isFile() && entry.name.endsWith(".jsonl"))
                result.push(fullPath);
        }
    }
    return result.sort((left, right) => left.localeCompare(right));
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
