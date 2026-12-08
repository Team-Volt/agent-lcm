import path from "node:path";
import { harnessSessionId } from "./events.js";
import { mapHarnessEvent } from "./harnesses.js";
import { sanitizeForStorage, sha256 } from "./redact.js";
export function prepareImportedEvent(event, payload, limits, inputBytes = event.original_bytes) {
    if (!limits ||
        event.hook_event !== "PostToolUse" ||
        inputBytes > limits.maxOverflowInputBytes ||
        (event.truncations.length === 0 && event.original_bytes <= limits.maxInputBytes))
        return { event };
    const maxBytes = limits.maxOverflowInputBytes;
    const full = sanitizeForStorage(payload, { maxStringBytes: maxBytes, maxPayloadBytes: maxBytes });
    const overflow = JSON.stringify(full.value);
    return Buffer.byteLength(overflow, "utf8") <= maxBytes ? { event, overflow } : { event };
}
export function mapImportedEvent(harness, nativeEvent, payload, source, position, at, overflowLimits) {
    const event = mapHarnessEvent(harness, nativeEvent, payload, { now: () => new Date(at), env: {} });
    const nativeSessionId = event.session_id.replace(new RegExp(`^${harness}:`, "u"), "");
    const eventId = sha256([harness, nativeSessionId, path.resolve(source), String(position), sha256(JSON.stringify(event.payload))].join("\0"));
    const imported = { ...event, session_id: harnessSessionId(harness, nativeSessionId), event_id: eventId };
    if (harness === "kiro" && event.hook_event === "PostToolUse" && overflowLimits) {
        const overflowPayload = { ...payload };
        for (const field of ["content", "result"]) {
            if (overflowPayload[field] === overflowPayload.tool_response)
                delete overflowPayload[field];
        }
        for (const field of ["rawInput", "parameters"]) {
            if (overflowPayload[field] === overflowPayload.tool_input)
                delete overflowPayload[field];
        }
        const inputBytes = Buffer.byteLength(JSON.stringify(overflowPayload), "utf8");
        return prepareImportedEvent(imported, overflowPayload, overflowLimits, inputBytes);
    }
    return prepareImportedEvent(imported, payload, overflowLimits);
}
