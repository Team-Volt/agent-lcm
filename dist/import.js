import { daemonRequest, ensureDaemon } from "./daemon-client.js";
import { readImportedSession } from "./import-formats.js";
import { importFiles, importSources, needsExportHarnesses } from "./import-sources.js";
import { acquireMaintenanceLock } from "./maintenance.js";
import { overflowReferenceFromEvent, prepareEventOverflow } from "./overflow.js";
import { readAllRawEvents } from "./raw-log.js";
const BATCH_SIZE = 5000;
const DAEMON_REQUEST_OVERHEAD_BYTES = 1024;
export async function importSessions(options) {
    if ((options.all === true) === (options.harness !== undefined))
        throw new Error("Pass exactly one of --all or --harness.");
    const report = {
        sessions_scanned: 0,
        sessions_imported: 0,
        events_imported: 0,
        events_skipped_duplicate: 0,
        records_rejected: 0,
        failures: [],
        needs_export: options.all ? needsExportHarnesses() : [],
    };
    const selections = importSources(options).map((selection) => ({
        ...selection,
        files: importFiles(selection.harness, selection.paths),
    }));
    const totalSessions = selections.reduce((total, selection) => total + selection.files.length, 0);
    options.onProgress?.({
        phase: "scan",
        totalSessions,
        harnesses: selections.map((selection) => ({ harness: selection.harness, sessions: selection.files.length })),
    });
    if (!options.dryRun)
        await ensureDaemon(options.config);
    const { config } = options;
    const pending = [];
    const maxBatchBytes = config.limits.maxInputBytes - DAEMON_REQUEST_OVERHEAD_BYTES;
    let pendingBytes = 2;
    let pendingOverflowBytes = 0;
    let legacyIdsFromRawLog;
    const flush = async () => {
        if (pending.length === 0)
            return;
        const overflowIds = pending.flatMap(({ event, overflow }) => overflow ? [event.event_id] : []);
        const release = overflowIds.length > 0 ? acquireMaintenanceLock(config, 5_000) : undefined;
        if (overflowIds.length > 0 && !release)
            throw new Error("Storage maintenance is running. Retry the import.");
        let ingested;
        try {
            let legacyIds;
            if (overflowIds.length > 0) {
                const response = await daemonRequest(config, "ingest", {
                    events: [], checkOverflowEventIds: overflowIds,
                });
                if (response.legacyEventIds)
                    legacyIds = new Set(response.legacyEventIds);
                else
                    legacyIds = legacyIdsFromRawLog ??= readLegacyOverflowEventIds(config);
            }
            const events = pending.map(({ event, overflow }) => {
                if (!overflow || legacyIds?.has(event.event_id))
                    return event;
                overflow.publish();
                return overflow.event;
            });
            ingested = await daemonRequest(config, "ingest", { events });
        }
        finally {
            release?.();
        }
        report.events_imported += ingested.imported;
        report.events_skipped_duplicate += ingested.skippedDuplicate;
        pending.length = 0;
        pendingBytes = 2;
        pendingOverflowBytes = 0;
    };
    for (const selection of selections) {
        const files = selection.files;
        const touchedSessions = new Set();
        let sessionsCompleted = 0;
        options.onProgress?.({
            phase: "harness_start", harness: selection.harness, sessionsCompleted, sessionsTotal: files.length,
            sessionsCompletedTotal: report.sessions_scanned, totalSessions,
        });
        if (files.length === 0) {
            if (!selection.optional)
                addFailure(report, selection.paths[0] ?? selection.harness, `No ${selection.harness} session files found.`);
            options.onProgress?.({
                phase: "harness_complete", harness: selection.harness, sessionsCompleted, sessionsTotal: 0,
                sessionsCompletedTotal: report.sessions_scanned, totalSessions,
            });
            continue;
        }
        for (const file of files) {
            report.sessions_scanned += 1;
            sessionsCompleted += 1;
            let importedSession = false;
            const onEvent = ({ event, overflow: content }) => {
                importedSession = true;
                if (options.dryRun)
                    return;
                try {
                    const overflow = content === undefined ? undefined : prepareEventOverflow(config, event, content);
                    const overflowBytes = overflow?.bytes ?? 0;
                    const itemBytes = Buffer.byteLength(JSON.stringify(overflow?.event ?? event), "utf8");
                    if (itemBytes + 2 > maxBatchBytes)
                        throw new Error("Imported event exceeds the daemon request limit.");
                    const enqueue = () => {
                        pendingBytes += (pending.length > 0 ? 1 : 0) + itemBytes;
                        pendingOverflowBytes += overflowBytes;
                        pending.push({ event, overflow });
                        touchedSessions.add(event.session_id);
                    };
                    if (pending.length > 0 && (pending.length >= BATCH_SIZE ||
                        pendingBytes + 1 + itemBytes > maxBatchBytes ||
                        pendingOverflowBytes + overflowBytes > config.limits.maxOverflowInputBytes)) {
                        return flush().then(enqueue).catch(throwImportWriteError);
                    }
                    enqueue();
                }
                catch (error) {
                    throwImportWriteError(error);
                }
            };
            try {
                const errors = await readImportedSession(selection.harness, file, onEvent, options.dryRun ? undefined : config.limits);
                report.records_rejected += errors.length;
                for (const error of errors)
                    addFailure(report, error.source, error.error);
            }
            catch (error) {
                if (error instanceof ImportWriteError)
                    throw error.cause;
                report.records_rejected += 1;
                addFailure(report, file, error instanceof Error ? error.message : String(error));
            }
            if (importedSession)
                report.sessions_imported += 1;
            options.onProgress?.({
                phase: "session", harness: selection.harness, sessionsCompleted, sessionsTotal: files.length,
                sessionsCompletedTotal: report.sessions_scanned, totalSessions,
            });
        }
        await flush();
        if (!options.dryRun)
            await rebuildImportedSessions(options.config, touchedSessions, maxBatchBytes);
        options.onProgress?.({
            phase: "harness_complete", harness: selection.harness, sessionsCompleted, sessionsTotal: files.length,
            sessionsCompletedTotal: report.sessions_scanned, totalSessions,
        });
    }
    return report;
}
class ImportWriteError extends Error {
}
function throwImportWriteError(cause) {
    throw new ImportWriteError("Failed to write an imported event.", { cause });
}
function readLegacyOverflowEventIds(config) {
    const ids = new Set();
    for (const event of readAllRawEvents(config)) {
        if (event.hook_event === "PostToolUse" && !overflowReferenceFromEvent(event))
            ids.add(event.event_id);
    }
    return ids;
}
async function rebuildImportedSessions(config, sessions, maxBatchBytes) {
    let batch = [];
    let batchBytes = 2;
    const flush = async () => {
        if (batch.length === 0)
            return;
        await daemonRequest(config, "ingest", { events: [], rebuildSessions: batch });
        batch = [];
        batchBytes = 2;
    };
    for (const sessionId of sessions) {
        const itemBytes = Buffer.byteLength(JSON.stringify(sessionId), "utf8");
        if (itemBytes + 2 > maxBatchBytes)
            throw new Error("Imported session ID exceeds the daemon request limit.");
        if (batch.length > 0 && batchBytes + 1 + itemBytes > maxBatchBytes)
            await flush();
        batchBytes += (batch.length > 0 ? 1 : 0) + itemBytes;
        batch.push(sessionId);
    }
    await flush();
}
function addFailure(report, source, error) {
    report.failures.push({ source, error });
}
