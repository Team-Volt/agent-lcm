import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { loadConfig } from "./config.js";
import { parsePersistedEvent } from "./event-codec.js";
import { nextSegmentId, readManifest, segmentStoreState, segmentTimestampBounds, writeManifestAtomic } from "./raw-segments.js";
const RAW_LOG_LOCK_TIMEOUT_MS = 10_000;
const RAW_LOG_LOCK_POLL_MS = 10;
const DEFAULT_SEGMENT_CAP_BYTES = 64 * 1024 * 1024;
const RAW_READ_BUFFER_BYTES = 64 * 1024;
const RAW_LOG_LOCK_WAIT = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
export class RawLogLockTimeoutError extends Error {
    lockPath;
    constructor(lockPath) {
        super(`agent-lcm: raw log lock timeout: ${lockPath}`);
        this.name = "RawLogLockTimeoutError";
        this.lockPath = lockPath;
    }
}
export function withRawLogLock(rawLogPath, callback) {
    fs.mkdirSync(path.dirname(rawLogPath), { recursive: true, mode: 0o700 });
    const lockPath = `${rawLogPath}.lock.sqlite`;
    const deadline = Date.now() + RAW_LOG_LOCK_TIMEOUT_MS;
    const coordinator = new DatabaseSync(lockPath, { timeout: RAW_LOG_LOCK_POLL_MS });
    let transactionOpen = false;
    try {
        fs.chmodSync(lockPath, 0o600);
        while (!transactionOpen) {
            try {
                coordinator.exec("BEGIN IMMEDIATE");
                transactionOpen = true;
            }
            catch (error) {
                if (!isSqliteBusy(error))
                    throw error;
                waitForRawLogLock(deadline, lockPath);
            }
        }
        // ponytail: one writer lock is enough; shard only if raw-log contention becomes measurable.
        return callback();
    }
    finally {
        if (transactionOpen)
            coordinator.exec("ROLLBACK");
        coordinator.close();
    }
}
function waitForRawLogLock(deadline, lockPath) {
    if (Date.now() >= deadline) {
        throw new RawLogLockTimeoutError(lockPath);
    }
    Atomics.wait(RAW_LOG_LOCK_WAIT, 0, 0, RAW_LOG_LOCK_POLL_MS);
}
function isSqliteBusy(error) {
    return error instanceof Error && Reflect.get(error, "errcode") === 5;
}
export function appendRawEvents(rawLogPath, events) {
    if (events.length === 0)
        return;
    fs.mkdirSync(path.dirname(rawLogPath), { recursive: true, mode: 0o700 });
    const existed = fs.existsSync(rawLogPath);
    const previousSize = existed ? fs.statSync(rawLogPath).size : 0;
    const separator = rawLogNeedsSeparator(rawLogPath) ? "\n" : "";
    try {
        fs.appendFileSync(rawLogPath, `${separator}${events.map((event) => JSON.stringify(event)).join("\n")}\n`, { mode: 0o600 });
        fsyncPath(rawLogPath, true);
        if (!existed && process.platform !== "win32")
            fsyncPath(path.dirname(rawLogPath));
    }
    catch (error) {
        try {
            restoreRawLog(rawLogPath, existed, previousSize);
        }
        catch (rollbackError) {
            throw new AggregateError([error, rollbackError], "Raw log append failed and rollback failed.");
        }
        throw error;
    }
}
export function appendSegmentedEvents(config, events, options = {}) {
    if (events.length === 0)
        return [];
    const segmentCapBytes = options.segmentCapBytes ?? DEFAULT_SEGMENT_CAP_BYTES;
    if (!Number.isSafeInteger(segmentCapBytes) || segmentCapBytes <= 0) {
        throw new Error("Segment cap must be a positive integer.");
    }
    const locations = [];
    let activeSize = rawLogStat(config.rawLogPath)?.size ?? 0;
    let separatorBytes = rawLogNeedsSeparator(config.rawLogPath) ? 1 : 0;
    let segmentId = activeSegmentId(config);
    let pending = [];
    const flush = () => {
        if (pending.length === 0)
            return;
        for (const location of appendActiveEvents(config.rawLogPath, segmentId, pending))
            locations.push(location);
        pending = [];
    };
    for (const event of events) {
        const serialized = Buffer.from(`${JSON.stringify(event)}\n`, "utf8");
        if (activeSize > 0 && activeSize + separatorBytes + serialized.length > segmentCapBytes) {
            flush();
            rotateActiveRawLog(config);
            activeSize = 0;
            separatorBytes = 0;
            segmentId = activeSegmentId(config);
        }
        pending.push(serialized);
        activeSize += separatorBytes + serialized.length;
        separatorBytes = 0;
    }
    flush();
    return locations;
}
export function* readAllRawEvents(config) {
    for (const located of readAllLocatedRawEvents(config))
        yield located.event;
}
export function* readAllLocatedRawEvents(config, onMalformedLine) {
    const manifest = readManifest(config.manifestPath);
    if (manifest.migration?.complete === false) {
        for (const event of readRawFileEvents(relativeStorePath(config, manifest.migration.legacy_path), onMalformedLine))
            yield { event };
        yield* readActiveRawEvents(config, onMalformedLine);
        return;
    }
    for (const record of manifest.segments) {
        yield* readSegmentLocatedEvents(config, record, onMalformedLine);
    }
    yield* readActiveRawEvents(config, onMalformedLine);
}
export function* readActiveRawEvents(config, onMalformedLine) {
    yield* readRawFileLocatedEvents(config.rawLogPath, activeSegmentId(config), onMalformedLine);
}
export function readAllRawLog(config) {
    const events = [];
    let malformedLineCount = 0;
    const manifest = readManifest(config.manifestPath);
    if (manifest.migration?.complete === false) {
        const legacy = readRawLog(relativeStorePath(config, manifest.migration.legacy_path));
        const active = readRawLog(config.rawLogPath);
        return {
            events: [...legacy.events, ...active.events],
            malformedLineCount: legacy.malformedLineCount + active.malformedLineCount,
        };
    }
    for (const record of manifest.segments) {
        const result = readSegmentLog(config, record);
        events.push(...result.events);
        malformedLineCount += result.malformedLineCount;
    }
    const active = readRawLog(config.rawLogPath);
    events.push(...active.events);
    return { events, malformedLineCount: malformedLineCount + active.malformedLineCount };
}
export function readLocatedEvent(config, location) {
    return createLocatedEventReader(config)(location);
}
export function createLocatedEventReader(config) {
    const cachedSegments = new Map();
    return (location) => {
        const record = readManifest(config.manifestPath).segments.find((segment) => segment.id === location.segmentId);
        const targetPath = record
            ? segmentPath(config, record)
            : location.segmentId === activeSegmentId(config) ? config.rawLogPath : undefined;
        if (!targetPath)
            throw new Error(`Unknown raw segment: ${location.segmentId}`);
        if (!Number.isSafeInteger(location.offset) || location.offset < 0 || !Number.isSafeInteger(location.length) || location.length <= 0) {
            throw new Error("Invalid raw event location.");
        }
        if (record) {
            const stat = fs.statSync(targetPath, { bigint: true });
            const state = `${JSON.stringify(record)}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
            const cached = cachedSegments.get(record.id);
            // Refresh only after verification succeeds; a changed archive must never reuse stale evidence.
            const content = cached?.state === state ? cached.content : readVerifiedSegmentContent(targetPath, record);
            cachedSegments.delete(record.id);
            cachedSegments.set(record.id, { state, content });
            const oldestSegmentId = cachedSegments.keys().next().value;
            if (oldestSegmentId !== undefined && cachedSegments.size > 2)
                cachedSegments.delete(oldestSegmentId);
            const serialized = content.subarray(location.offset, location.offset + location.length);
            if (serialized.length !== location.length)
                throw new Error("Raw event location is outside the segment.");
            const event = parsePersistedEvent(serialized.toString("utf8").trim());
            if (!event)
                throw new Error("Raw event location does not contain a persisted event.");
            return event;
        }
        const descriptor = fs.openSync(targetPath, "r");
        try {
            const serialized = Buffer.allocUnsafe(location.length);
            const bytesRead = fs.readSync(descriptor, serialized, 0, serialized.length, location.offset);
            if (bytesRead !== serialized.length)
                throw new Error("Raw event location is outside the segment.");
            const event = parsePersistedEvent(serialized.toString("utf8").trim());
            if (!event)
                throw new Error("Raw event location does not contain a persisted event.");
            return event;
        }
        finally {
            fs.closeSync(descriptor);
        }
    };
}
function restoreRawLog(rawLogPath, existed, previousSize) {
    if (existed) {
        fs.truncateSync(rawLogPath, previousSize);
        fsyncPath(rawLogPath, true);
        return;
    }
    if (fs.existsSync(rawLogPath))
        fs.unlinkSync(rawLogPath);
    if (process.platform !== "win32")
        fsyncPath(path.dirname(rawLogPath));
}
function rawLogNeedsSeparator(rawLogPath) {
    if (!fs.existsSync(rawLogPath))
        return false;
    const size = fs.statSync(rawLogPath).size;
    if (size === 0)
        return false;
    const descriptor = fs.openSync(rawLogPath, "r");
    try {
        const lastByte = Buffer.allocUnsafe(1);
        return fs.readSync(descriptor, lastByte, 0, 1, size - 1) === 1 && lastByte[0] !== 0x0a;
    }
    finally {
        fs.closeSync(descriptor);
    }
}
function fsyncPath(targetPath, writable = false) {
    const descriptor = fs.openSync(targetPath, writable ? "r+" : "r");
    try {
        fs.fsyncSync(descriptor);
    }
    finally {
        fs.closeSync(descriptor);
    }
}
export function readRawLog(rawLogPath) {
    if (!fs.existsSync(rawLogPath))
        return { events: [], malformedLineCount: 0 };
    const events = [];
    let malformedLineCount = 0;
    for (const line of readRawFileLines(rawLogPath)) {
        if (line.trim().length === 0)
            continue;
        const event = parsePersistedEvent(line);
        if (event)
            events.push(event);
        else
            malformedLineCount += 1;
    }
    return { events, malformedLineCount };
}
export function readRawEvents(rawLogPath) {
    const config = loadConfig({ home: path.dirname(rawLogPath) });
    if (rawLogPath === config.rawLogPath && fs.existsSync(config.manifestPath)) {
        return Array.from(readAllRawEvents(config));
    }
    return readRawLog(rawLogPath).events;
}
export function readRawEventIds(rawLogPath) {
    return new Set(readRawEvents(rawLogPath).map((event) => event.event_id));
}
export function rawLogStat(rawLogPath) {
    return fs.existsSync(rawLogPath) ? fs.statSync(rawLogPath) : undefined;
}
export function rawLogState(rawLogPath) {
    const stat = rawLogStat(rawLogPath);
    return stat
        ? { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs }
        : { size: 0, mtimeMs: 0, ctimeMs: 0 };
}
export function segmentedRawLogState(config) {
    return {
        ...rawLogState(config.rawLogPath),
        segmentState: segmentStoreState(readManifest(config.manifestPath)),
    };
}
function appendActiveEvents(rawLogPath, segmentId, serialized) {
    fs.mkdirSync(path.dirname(rawLogPath), { recursive: true, mode: 0o700 });
    const existed = fs.existsSync(rawLogPath);
    const previousSize = existed ? fs.statSync(rawLogPath).size : 0;
    const separator = previousSize === 0 || !rawLogNeedsSeparator(rawLogPath) ? Buffer.alloc(0) : Buffer.from("\n");
    try {
        fs.appendFileSync(rawLogPath, Buffer.concat([separator, ...serialized]), { mode: 0o600 });
        fsyncPath(rawLogPath, true);
        if (!existed && process.platform !== "win32")
            fsyncPath(path.dirname(rawLogPath));
    }
    catch (error) {
        try {
            restoreRawLog(rawLogPath, existed, previousSize);
        }
        catch (rollbackError) {
            throw new AggregateError([error, rollbackError], "Raw log append failed and rollback failed.");
        }
        throw error;
    }
    let offset = previousSize + separator.length;
    return serialized.map((content) => {
        const location = { segmentId, offset, length: content.length };
        offset += content.length;
        return location;
    });
}
function rotateActiveRawLog(config) {
    if (!fs.existsSync(config.rawLogPath) || fs.statSync(config.rawLogPath).size === 0)
        return;
    const manifest = readManifest(config.manifestPath);
    const id = nextSegmentId(manifest);
    const relativePath = path.join("segments", `${id}.jsonl`);
    const destinationPath = path.join(config.home, relativePath);
    if (fs.existsSync(destinationPath))
        throw new Error(`Raw segment already exists: ${id}`);
    const summary = summarizeRawFile(config.rawLogPath);
    fs.mkdirSync(config.segmentsDir, { recursive: true, mode: 0o700 });
    fsyncPath(config.rawLogPath, true);
    fs.renameSync(config.rawLogPath, destinationPath);
    try {
        writeManifestAtomic(config.manifestPath, {
            ...manifest,
            segments: [...manifest.segments, {
                    id,
                    path: relativePath,
                    compressed: false,
                    byte_count: summary.byteCount,
                    event_count: summary.eventCount,
                    first_timestamp: summary.firstTimestamp,
                    last_timestamp: summary.lastTimestamp,
                    sha256: summary.sha256,
                }],
        });
        if (process.platform !== "win32")
            fsyncPath(config.home);
    }
    catch (error) {
        fs.renameSync(destinationPath, config.rawLogPath);
        throw error;
    }
}
function activeSegmentId(config) {
    return nextSegmentId(readManifest(config.manifestPath));
}
function segmentPath(config, record) {
    const targetPath = path.resolve(config.home, record.path);
    const relative = path.relative(config.home, targetPath);
    if (relative === "" || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error(`Segment path escapes the LCM home: ${record.id}`);
    }
    return targetPath;
}
function* readSegmentLocatedEvents(config, record, onMalformedLine) {
    const targetPath = segmentPath(config, record);
    if (!record.compressed) {
        verifyPlainSegment(targetPath, record);
        yield* readRawFileLocatedEvents(targetPath, record.id, onMalformedLine);
        return;
    }
    yield* readRawBufferLocatedEvents(readVerifiedSegmentContent(targetPath, record), record.id, onMalformedLine);
}
function readSegmentLog(config, record) {
    const targetPath = segmentPath(config, record);
    if (record.compressed)
        return parseRawBuffer(readVerifiedSegmentContent(targetPath, record));
    verifyPlainSegment(targetPath, record);
    return readRawLog(targetPath);
}
function verifyPlainSegment(targetPath, record) {
    verifySegmentChecksum(record, fs.statSync(targetPath).size, hashRawFile(targetPath));
}
function readVerifiedSegmentContent(targetPath, record) {
    const stored = fs.readFileSync(targetPath);
    const content = record.compressed
        ? gunzipSync(stored, { maxOutputLength: Math.max(1, record.byte_count) })
        : stored;
    verifySegmentChecksum(record, content.length, createHash("sha256").update(content).digest("hex"));
    return content;
}
function verifySegmentChecksum(record, bytes, digest) {
    if (bytes !== record.byte_count || digest !== record.sha256.toLowerCase()) {
        throw new Error(`Segment checksum failed: ${record.id}`);
    }
}
function parseRawBuffer(content) {
    const events = [];
    let malformedLineCount = 0;
    for (const line of content.toString("utf8").split(/\r?\n/u)) {
        if (line.trim().length === 0)
            continue;
        const event = parsePersistedEvent(line);
        if (event)
            events.push(event);
        else
            malformedLineCount += 1;
    }
    return { events, malformedLineCount };
}
function relativeStorePath(config, relativePath) {
    const targetPath = path.resolve(config.home, relativePath);
    const relative = path.relative(config.home, targetPath);
    if (relative === "" || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error("Raw store path escapes the LCM home.");
    }
    return targetPath;
}
function summarizeRawFile(rawLogPath) {
    const stat = fs.statSync(rawLogPath);
    const events = readRawLog(rawLogPath).events;
    const timestamps = segmentTimestampBounds(events.map((event) => event.timestamp));
    return {
        byteCount: stat.size,
        eventCount: events.length,
        ...timestamps,
        sha256: hashRawFile(rawLogPath),
    };
}
function hashRawFile(rawLogPath) {
    const descriptor = fs.openSync(rawLogPath, "r");
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(RAW_READ_BUFFER_BYTES);
    try {
        for (let offset = 0;; offset += RAW_READ_BUFFER_BYTES) {
            const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, offset);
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
function* readRawFileEvents(rawLogPath, onMalformedLine) {
    if (!fs.existsSync(rawLogPath))
        return;
    for (const line of readRawFileLines(rawLogPath)) {
        if (line.trim().length === 0)
            continue;
        const event = parsePersistedEvent(line);
        if (event)
            yield event;
        else
            onMalformedLine?.();
    }
}
function* readRawFileLocatedEvents(rawLogPath, segmentId, onMalformedLine) {
    if (!fs.existsSync(rawLogPath))
        return;
    for (const record of readRawFileLineRecords(rawLogPath)) {
        if (record.line.trim().length === 0)
            continue;
        const event = parsePersistedEvent(record.line);
        if (event) {
            yield { event, location: { segmentId, offset: record.offset, length: record.length } };
        }
        else
            onMalformedLine?.();
    }
}
function* readRawBufferLocatedEvents(content, segmentId, onMalformedLine) {
    let lineStart = 0;
    for (let index = 0; index <= content.length; index += 1) {
        if (index < content.length && content[index] !== 0x0a)
            continue;
        const length = index - lineStart + (index < content.length ? 1 : 0);
        const line = content.subarray(lineStart, index).toString("utf8").replace(/\r$/u, "");
        if (line.trim().length > 0) {
            const event = parsePersistedEvent(line);
            if (event)
                yield { event, location: { segmentId, offset: lineStart, length } };
            else
                onMalformedLine?.();
        }
        lineStart = index + 1;
    }
}
function* readRawFileLines(rawLogPath) {
    for (const record of readRawFileLineRecords(rawLogPath))
        yield record.line;
}
function* readRawFileLineRecords(rawLogPath) {
    const descriptor = fs.openSync(rawLogPath, "r");
    const buffer = Buffer.allocUnsafe(RAW_READ_BUFFER_BYTES);
    let remainder = Buffer.alloc(0);
    let remainderOffset = 0;
    try {
        for (let offset = 0;; offset += RAW_READ_BUFFER_BYTES) {
            const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, offset);
            if (bytesRead === 0)
                break;
            const input = remainder.length === 0
                ? Buffer.from(buffer.subarray(0, bytesRead))
                : Buffer.concat([remainder, buffer.subarray(0, bytesRead)]);
            let lineStart = 0;
            for (let index = 0; index < input.length; index += 1) {
                if (input[index] !== 0x0a)
                    continue;
                const line = input.subarray(lineStart, index);
                yield {
                    line: line.toString("utf8").replace(/\r$/u, ""),
                    offset: remainderOffset + lineStart,
                    length: index - lineStart + 1,
                };
                lineStart = index + 1;
            }
            remainder = Buffer.from(input.subarray(lineStart));
            remainderOffset += lineStart;
        }
        if (remainder.length > 0) {
            yield {
                line: remainder.toString("utf8").replace(/\r$/u, ""),
                offset: remainderOffset,
                length: remainder.length,
            };
        }
    }
    finally {
        fs.closeSync(descriptor);
    }
}
