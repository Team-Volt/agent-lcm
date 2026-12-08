import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import { parsePersistedEvent } from "./event-codec.js";
import { segmentedRawLogState, withRawLogLock } from "./raw-log.js";
import { emptySegmentManifest, nextSegmentId, readManifest, segmentTimestampBounds, writeManifestAtomic } from "./raw-segments.js";
import { advanceRawLogState, backfillLocatorMetadata, clearVerifiedRawJson, indexEventInTransaction, indexedRawLogState, invalidateRawLogState, isRawLogIndexed, recordRawLogState, segmentsNeedRawJsonClearing, } from "./storage-persistence.js";
import { registerStoredEventReader } from "./stored-event.js";
const LEGACY_RELATIVE_PATH = "segments/legacy.jsonl";
const DEFAULT_SEGMENT_CAP_BYTES = 64 * 1024 * 1024;
const READ_BUFFER_BYTES = 64 * 1024;
export function cutOverLegacyLog(config) {
    return withRawLogLock(config.rawLogPath, () => {
        if (fs.existsSync(config.manifestPath))
            return false;
        const legacyPath = path.join(config.home, LEGACY_RELATIVE_PATH);
        if (fs.existsSync(legacyPath)) {
            if (fs.existsSync(config.rawLogPath) && fs.statSync(config.rawLogPath).size > 0) {
                throw new Error("Cannot recover legacy migration while the active raw log contains events.");
            }
            if (!fs.existsSync(config.rawLogPath))
                fs.writeFileSync(config.rawLogPath, "", { mode: 0o600, flag: "wx" });
            writeManifestAtomic(config.manifestPath, {
                version: 1,
                migration: { legacy_path: LEGACY_RELATIVE_PATH, offset: 0, complete: false },
                segments: [],
            });
            return true;
        }
        if (!fs.existsSync(config.rawLogPath) || fs.statSync(config.rawLogPath).size === 0) {
            writeManifestAtomic(config.manifestPath, emptySegmentManifest());
            return false;
        }
        fs.mkdirSync(config.segmentsDir, { recursive: true, mode: 0o700 });
        fs.renameSync(config.rawLogPath, legacyPath);
        fsyncDirectory(config.segmentsDir);
        fsyncDirectory(config.home);
        try {
            fs.writeFileSync(config.rawLogPath, "", { mode: 0o600, flag: "wx" });
            writeManifestAtomic(config.manifestPath, {
                version: 1,
                migration: { legacy_path: LEGACY_RELATIVE_PATH, offset: 0, complete: false },
                segments: [],
            });
            return true;
        }
        catch (error) {
            if (fs.existsSync(config.rawLogPath) && fs.statSync(config.rawLogPath).size === 0)
                fs.unlinkSync(config.rawLogPath);
            fs.renameSync(legacyPath, config.rawLogPath);
            throw error;
        }
    });
}
export function migrationInProgress(config) {
    if (!fs.existsSync(config.manifestPath))
        return false;
    return readManifest(config.manifestPath).migration?.complete === false;
}
export function acquireMaintenanceLock(config, timeout = 0) {
    fs.mkdirSync(config.home, { recursive: true, mode: 0o700 });
    const coordinator = new DatabaseSync(config.maintenancePath, { timeout });
    try {
        fs.chmodSync(config.maintenancePath, 0o600);
        coordinator.exec("BEGIN IMMEDIATE");
        return () => coordinator.close();
    }
    catch (error) {
        coordinator.close();
        if (error instanceof Error && Reflect.get(error, "errcode") === 5)
            return undefined;
        throw error;
    }
}
export function runMaintenanceOnce(config, options = {}) {
    const empty = { migrated: 0, compressed: 0, expired: 0, cleared: 0, quarantined: 0, errors: [] };
    if (!fs.existsSync(config.manifestPath))
        return empty;
    const release = acquireMaintenanceLock(config);
    if (!release)
        return empty;
    try {
        const migration = migrateLegacy(config, options);
        if (migrationInProgress(config) || migration.errors.length > 0)
            return migration;
        const segments = maintainSegments(config, options.now ?? (() => new Date()));
        return {
            migrated: migration.migrated,
            compressed: segments.compressed,
            expired: segments.expired,
            cleared: segments.cleared,
            quarantined: migration.quarantined,
            errors: segments.errors,
        };
    }
    finally {
        release();
    }
}
export function maintenanceNeeded(config) {
    if (!fs.existsSync(config.manifestPath))
        return false;
    const manifest = readManifest(config.manifestPath);
    const retentionCutoff = Date.now() - (config.retentionDays ?? Number.POSITIVE_INFINITY) * 24 * 60 * 60 * 1_000;
    return manifest.migration?.complete === false
        || manifest.segments.some((record) => !record.compressed)
        || archivedPayloadClearingNeeded(config, manifest.segments.map((record) => record.id))
        || (config.configError === undefined && manifest.segments.some((record) => Date.parse(record.last_timestamp) < retentionCutoff));
}
function archivedPayloadClearingNeeded(config, segmentIds) {
    if (segmentIds.length === 0 || !fs.existsSync(config.indexPath))
        return false;
    let db;
    try {
        db = new DatabaseSync(config.indexPath, { readOnly: true });
        return segmentsNeedRawJsonClearing(db, segmentIds);
    }
    catch (error) {
        if (error instanceof Error)
            return true;
        throw error;
    }
    finally {
        db?.close();
    }
}
function migrateLegacy(config, options) {
    const initial = readManifest(config.manifestPath);
    const migration = initial.migration;
    if (!migration || migration.complete) {
        return { migrated: 0, compressed: 0, expired: 0, cleared: 0, quarantined: 0, errors: [] };
    }
    const legacyPath = path.join(config.home, migration.legacy_path);
    if (!fs.existsSync(legacyPath)) {
        return { migrated: 0, compressed: 0, expired: 0, cleared: 0, quarantined: 0, errors: ["Legacy migration source is missing."] };
    }
    const segmentCapBytes = options.segmentCapBytes ?? DEFAULT_SEGMENT_CAP_BYTES;
    if (!Number.isSafeInteger(segmentCapBytes) || segmentCapBytes <= 0)
        throw new TypeError("Segment cap must be a positive integer.");
    const maxSegments = options.maxSegments ?? Number.POSITIVE_INFINITY;
    if (!(maxSegments === Number.POSITIVE_INFINITY || (Number.isSafeInteger(maxSegments) && maxSegments > 0))) {
        throw new TypeError("Maximum segment count must be a positive integer.");
    }
    const db = fs.existsSync(config.indexPath) ? new DatabaseSync(config.indexPath, { timeout: 5_000 }) : undefined;
    if (db) {
        registerStoredEventReader(db, config);
        backfillLocatorMetadata(db);
    }
    let migrated = 0;
    let quarantined = quarantineCount(config);
    let segmentsWritten = 0;
    try {
        for (;;) {
            const current = readManifest(config.manifestPath);
            const state = current.migration;
            if (!state || state.complete || segmentsWritten >= maxSegments)
                break;
            const batch = readMigrationBatch(legacyPath, state.offset, segmentCapBytes, db);
            for (const record of batch.quarantines)
                writeQuarantine(config, record);
            quarantined = quarantineCount(config);
            if (batch.events.length > 0) {
                const record = publishLegacySegment(config, current.segments, batch.events, batch.nextOffset, db);
                migrated += record.event_count;
                segmentsWritten += 1;
            }
            else {
                updateMigrationOffset(config, batch.nextOffset);
            }
            if (!batch.eof)
                continue;
            const missingLocators = db
                ? Number(db.prepare("SELECT COUNT(*) AS count FROM events WHERE segment_id IS NULL").get()?.count ?? 0)
                : 0;
            const errors = [
                ...(quarantined > 0 ? [`${quarantined} malformed legacy records were quarantined.`] : []),
                ...(missingLocators > 0 ? [`${missingLocators} indexed events have no raw locator.`] : []),
            ];
            finishMigration(config, batch.nextOffset, errors[0]);
            if (errors.length === 0)
                fs.unlinkSync(legacyPath);
            return { migrated, compressed: 0, expired: 0, cleared: 0, quarantined, errors };
        }
    }
    finally {
        db?.close();
    }
    return { migrated, compressed: 0, expired: 0, cleared: 0, quarantined, errors: [] };
}
function maintainSegments(config, now) {
    let cleared = 0;
    let compressed = 0;
    const errors = [];
    const db = fs.existsSync(config.indexPath) ? new DatabaseSync(config.indexPath, { timeout: 5_000 }) : undefined;
    if (db) {
        registerStoredEventReader(db, config);
        backfillLocatorMetadata(db);
    }
    try {
        for (const record of readManifest(config.manifestPath).segments) {
            try {
                if (record.compressed)
                    verifyArchivedSegment(config, record);
                else {
                    compressSegment(config, record, db);
                    compressed += 1;
                }
            }
            catch (error) {
                errors.push(error instanceof Error ? error.message : String(error));
                continue;
            }
            if (db)
                cleared += clearVerifiedRawJson(db, record.id);
        }
        const retention = expireSegments(config, db, now());
        errors.push(...retention.errors);
        if (db && (cleared > 0 || retention.expired > 0)) {
            db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
            db.exec("VACUUM");
        }
        return { migrated: 0, compressed, expired: retention.expired, cleared, quarantined: 0, errors };
    }
    finally {
        db?.close();
    }
}
function expireSegments(config, db, now) {
    if (config.configError)
        return { expired: 0, errors: [config.configError] };
    if (config.retentionDays === undefined)
        return { expired: 0, errors: [] };
    const cutoff = new Date(now.getTime() - config.retentionDays * 24 * 60 * 60 * 1_000).toISOString();
    const manifest = readManifest(config.manifestPath);
    const expired = manifest.segments.filter((record) => record.last_timestamp < cutoff);
    if (expired.length === 0)
        return { expired: 0, errors: [] };
    const expiredIds = new Set(expired.map((record) => record.id));
    const publishExpiration = () => withRawLogLock(config.rawLogPath, () => {
        const before = segmentedRawLogState(config);
        const current = readManifest(config.manifestPath);
        const next = { ...current, segments: current.segments.filter((record) => !expiredIds.has(record.id)) };
        const activeId = nextSegmentId(current);
        if (nextSegmentId(next) !== activeId)
            next.minimum_active_segment_id = activeId;
        writeManifestAtomic(config.manifestPath, next);
        return { before, after: segmentedRawLogState(config) };
    });
    const readDataVersion = db?.prepare("PRAGMA data_version");
    let previouslyIndexed;
    let removalVersion;
    if (db) {
        db.exec("BEGIN IMMEDIATE");
        try {
            previouslyIndexed = indexedRawLogState(db);
            invalidateRawLogState(db);
            for (const record of expired) {
                db.prepare("DELETE FROM event_fts WHERE rowid IN (SELECT rowid FROM events WHERE segment_id = ?1)").run(record.id);
                db.prepare("DELETE FROM file_refs WHERE observed_event_id IN (SELECT event_id FROM events WHERE segment_id = ?1)").run(record.id);
                db.prepare("DELETE FROM events WHERE segment_id = ?1").run(record.id);
            }
            db.prepare(`
        UPDATE sessions SET event_count = (SELECT COUNT(*) FROM events WHERE events.session_id = sessions.session_id)
      `).run();
            removalVersion = Number(readDataVersion?.get()?.data_version);
            db.exec("COMMIT");
        }
        catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
    }
    const state = publishExpiration();
    if (db && previouslyIndexed === JSON.stringify(state.before)) {
        db.exec("BEGIN IMMEDIATE");
        try {
            if (removalVersion === Number(readDataVersion?.get()?.data_version)
                && JSON.stringify(state.after) === JSON.stringify(segmentedRawLogState(config))) {
                recordRawLogState(db, state.after);
            }
            db.exec("COMMIT");
        }
        catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
    }
    for (const record of expired) {
        const targetPath = path.join(config.home, record.path);
        if (fs.existsSync(targetPath))
            fs.unlinkSync(targetPath);
    }
    if (db && isRawLogIndexed(db, config))
        removeOrphanOverflow(config, db);
    return { expired: expired.length, errors: [] };
}
function removeOrphanOverflow(config, db) {
    if (!fs.existsSync(config.overflowDir))
        return;
    const live = new Set(db.prepare("SELECT DISTINCT overflow_sha256 FROM events WHERE overflow_sha256 IS NOT NULL").all()
        .map((row) => row.overflow_sha256)
        .filter((value) => typeof value === "string"));
    for (const name of fs.readdirSync(config.overflowDir)) {
        const match = /^([a-f0-9]{64})\.json$/u.exec(name);
        if (!match || live.has(match[1]))
            continue;
        const targetPath = path.join(config.overflowDir, name);
        if (fs.lstatSync(targetPath).isFile())
            fs.unlinkSync(targetPath);
    }
}
function compressSegment(config, record, db) {
    const plainPath = path.join(config.home, record.path);
    const plain = fs.readFileSync(plainPath);
    verifySegmentContent(plain, record);
    const compressed = gzipSync(plain, { level: 6 });
    verifySegmentContent(gunzipSync(compressed), record);
    const relativePath = `${record.path}.gz`;
    const compressedPath = path.join(config.home, relativePath);
    const temporaryPath = `${compressedPath}.tmp`;
    const descriptor = fs.openSync(temporaryPath, "w", 0o600);
    try {
        fs.writeFileSync(descriptor, compressed);
        fs.fsyncSync(descriptor);
    }
    finally {
        fs.closeSync(descriptor);
    }
    fs.renameSync(temporaryPath, compressedPath);
    const state = withRawLogLock(config.rawLogPath, () => {
        const before = segmentedRawLogState(config);
        const manifest = readManifest(config.manifestPath);
        writeManifestAtomic(config.manifestPath, {
            ...manifest,
            segments: manifest.segments.map((current) => current.id === record.id
                ? { ...current, path: relativePath, compressed: true }
                : current),
        });
        return { before, after: segmentedRawLogState(config) };
    });
    fs.unlinkSync(plainPath);
    if (db)
        advanceRawLogState(db, state.before, state.after);
}
function verifyArchivedSegment(config, record) {
    verifySegmentContent(gunzipSync(fs.readFileSync(path.join(config.home, record.path))), record);
}
function verifySegmentContent(content, record) {
    if (hashBuffer(content) !== record.sha256)
        throw new Error(`Segment checksum failed: ${record.id}`);
    const events = content.toString("utf8").split(/\r?\n/u).filter((line) => line.length > 0);
    if (events.length !== record.event_count || events.some((line) => parsePersistedEvent(line) === undefined)) {
        throw new Error(`Segment event count failed: ${record.id}`);
    }
}
function readMigrationBatch(legacyPath, startOffset, segmentCapBytes, db) {
    const descriptor = fs.openSync(legacyPath, "r");
    const readBuffer = Buffer.allocUnsafe(READ_BUFFER_BYTES);
    const events = [];
    const quarantines = [];
    let canonicalBytes = 0;
    let readPosition = startOffset;
    let pending = Buffer.alloc(0);
    let pendingOffset = startOffset;
    try {
        for (;;) {
            const bytesRead = fs.readSync(descriptor, readBuffer, 0, readBuffer.length, readPosition);
            if (bytesRead === 0) {
                if (pending.length > 0) {
                    const result = addLegacyLine(pending, pendingOffset, events, quarantines, canonicalBytes, segmentCapBytes, db);
                    if (!result.added)
                        return { events, quarantines, nextOffset: pendingOffset, eof: false };
                    canonicalBytes = result.canonicalBytes;
                    readPosition = pendingOffset + pending.length;
                }
                return { events, quarantines, nextOffset: readPosition, eof: true };
            }
            const input = pending.length === 0
                ? Buffer.from(readBuffer.subarray(0, bytesRead))
                : Buffer.concat([pending, readBuffer.subarray(0, bytesRead)]);
            const inputOffset = pendingOffset;
            readPosition += bytesRead;
            let lineStart = 0;
            for (let index = 0; index < input.length; index += 1) {
                if (input[index] !== 0x0a)
                    continue;
                const lineOffset = inputOffset + lineStart;
                const line = input.subarray(lineStart, index);
                const result = addLegacyLine(line, lineOffset, events, quarantines, canonicalBytes, segmentCapBytes, db, 1);
                if (!result.added)
                    return { events, quarantines, nextOffset: lineOffset, eof: false };
                canonicalBytes = result.canonicalBytes;
                lineStart = index + 1;
                if (canonicalBytes >= segmentCapBytes || inputOffset + lineStart - startOffset >= segmentCapBytes) {
                    return { events, quarantines, nextOffset: inputOffset + lineStart, eof: inputOffset + lineStart === fs.fstatSync(descriptor).size };
                }
            }
            pending = Buffer.from(input.subarray(lineStart));
            pendingOffset = inputOffset + lineStart;
        }
    }
    finally {
        fs.closeSync(descriptor);
    }
}
function addLegacyLine(line, offset, events, quarantines, canonicalBytes, segmentCapBytes, db, newlineBytes = 0) {
    if (line.length === 0)
        return { added: true, canonicalBytes };
    const event = parsePersistedEvent(line.toString("utf8")) ?? repairMalformedEvent(line, db);
    if (!event) {
        quarantines.push({ offset, length: line.length + newlineBytes, sha256: hashBuffer(line) });
        return { added: true, canonicalBytes };
    }
    const serialized = Buffer.from(`${JSON.stringify(event)}\n`, "utf8");
    if (events.length > 0 && canonicalBytes + serialized.length > segmentCapBytes) {
        return { added: false, canonicalBytes };
    }
    events.push({ event, serialized, offset: canonicalBytes });
    return { added: true, canonicalBytes: canonicalBytes + serialized.length };
}
function repairMalformedEvent(line, db) {
    if (!db)
        return undefined;
    const match = /"event_id"\s*:\s*"([a-f0-9]{64})"/u.exec(line.subarray(0, 4_096).toString("utf8"));
    const eventId = match?.[1];
    if (!eventId)
        return undefined;
    const rawJson = db.prepare("SELECT raw_json FROM events WHERE event_id = ?1 AND raw_json <> ''").get(eventId)?.raw_json;
    if (typeof rawJson !== "string")
        return undefined;
    const event = parsePersistedEvent(rawJson);
    return event?.event_id === eventId ? event : undefined;
}
function publishLegacySegment(config, existingSegments, events, nextOffset, db) {
    const sequence = existingSegments.filter((segment) => segment.id.startsWith("legacy-")).length + 1;
    const id = `legacy-${String(sequence).padStart(16, "0")}`;
    const relativePath = `segments/${id}.jsonl`;
    const segmentPath = path.join(config.home, relativePath);
    const content = Buffer.concat(events.map((entry) => entry.serialized));
    const timestamps = segmentTimestampBounds(events.map((entry) => entry.event.timestamp));
    const record = {
        id,
        path: relativePath,
        compressed: false,
        byte_count: content.length,
        event_count: events.length,
        first_timestamp: timestamps.firstTimestamp,
        last_timestamp: timestamps.lastTimestamp,
        sha256: hashBuffer(content),
    };
    writeSegmentFile(segmentPath, content, record.sha256);
    if (db) {
        db.exec("BEGIN IMMEDIATE");
        try {
            const update = db.prepare(`
        UPDATE events SET segment_id = ?1, raw_offset = ?2, raw_length = ?3 WHERE event_id = ?4
      `);
            for (const entry of events) {
                const location = { segmentId: id, offset: entry.offset, length: entry.serialized.length };
                const indexed = indexEventInTransaction(db, entry.event, false, location);
                if (!indexed.inserted)
                    update.run(id, entry.offset, entry.serialized.length, entry.event.event_id);
            }
            db.exec("COMMIT");
        }
        catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
    }
    withRawLogLock(config.rawLogPath, () => {
        const manifest = readManifest(config.manifestPath);
        const legacySegments = manifest.segments.filter((segment) => segment.id.startsWith("legacy-"));
        const laterSegments = manifest.segments.filter((segment) => !segment.id.startsWith("legacy-"));
        writeManifestAtomic(config.manifestPath, {
            ...manifest,
            migration: { legacy_path: manifest.migration?.legacy_path ?? LEGACY_RELATIVE_PATH, offset: nextOffset, complete: false },
            segments: [...legacySegments, record, ...laterSegments],
        });
    });
    return record;
}
function writeSegmentFile(segmentPath, content, expectedHash) {
    if (fs.existsSync(segmentPath)) {
        if (hashFile(segmentPath) !== expectedHash)
            throw new Error(`Existing migration segment failed verification: ${segmentPath}`);
        return;
    }
    const temporaryPath = `${segmentPath}.tmp`;
    const descriptor = fs.openSync(temporaryPath, "w", 0o600);
    try {
        fs.writeFileSync(descriptor, content);
        fs.fsyncSync(descriptor);
    }
    finally {
        fs.closeSync(descriptor);
    }
    fs.renameSync(temporaryPath, segmentPath);
}
function updateMigrationOffset(config, offset) {
    withRawLogLock(config.rawLogPath, () => {
        const manifest = readManifest(config.manifestPath);
        writeManifestAtomic(config.manifestPath, {
            ...manifest,
            migration: { legacy_path: manifest.migration?.legacy_path ?? LEGACY_RELATIVE_PATH, offset, complete: false },
        });
    });
}
function finishMigration(config, offset, error) {
    withRawLogLock(config.rawLogPath, () => {
        const manifest = readManifest(config.manifestPath);
        writeManifestAtomic(config.manifestPath, {
            ...manifest,
            migration: {
                legacy_path: manifest.migration?.legacy_path ?? LEGACY_RELATIVE_PATH,
                offset,
                complete: true,
                ...(error ? { error } : {}),
            },
        });
    });
}
function writeQuarantine(config, record) {
    const quarantineDir = path.join(config.segmentsDir, "quarantine");
    fs.mkdirSync(quarantineDir, { recursive: true, mode: 0o700 });
    const targetPath = path.join(quarantineDir, `${String(record.offset).padStart(20, "0")}.json`);
    if (!fs.existsSync(targetPath))
        fs.writeFileSync(targetPath, JSON.stringify(record), { mode: 0o600, flag: "wx" });
}
function quarantineCount(config) {
    const quarantineDir = path.join(config.segmentsDir, "quarantine");
    if (!fs.existsSync(quarantineDir))
        return 0;
    return fs.readdirSync(quarantineDir).filter((name) => /^[0-9]{20}\.json$/u.test(name)).length;
}
function hashBuffer(value) {
    return createHash("sha256").update(value).digest("hex");
}
function hashFile(filePath) {
    const descriptor = fs.openSync(filePath, "r");
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(READ_BUFFER_BYTES);
    try {
        for (;;) {
            const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null);
            if (bytesRead === 0)
                break;
            hash.update(buffer.subarray(0, bytesRead));
        }
    }
    finally {
        fs.closeSync(descriptor);
    }
    return hash.digest("hex");
}
function fsyncDirectory(directory) {
    if (process.platform === "win32")
        return;
    const descriptor = fs.openSync(directory, "r");
    try {
        fs.fsyncSync(descriptor);
    }
    finally {
        fs.closeSync(descriptor);
    }
}
