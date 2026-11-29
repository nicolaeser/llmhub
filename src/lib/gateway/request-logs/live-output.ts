import "server-only";
import { asArray, asRecord, asString } from "@/lib/gateway/core";
import { responseTranscript } from "@/lib/gateway/request-logs/log-content";
import type { LiveOutput, TranscriptEntry } from "@/types/logs";

export const LIVE_ENTRY_CHARS = 2_000;
export const LIVE_MAX_ENTRIES = 8;
export const LIVE_MAX_CHARS = 8_000;
const LIVE_CUT_MARK = "…";

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function textTail(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let start = text.length - limit;
  if (isLowSurrogate(text.charCodeAt(start))) start += 1;
  return `${LIVE_CUT_MARK}${text.slice(start)}`;
}

function clipEntry(entry: TranscriptEntry): { entry: TranscriptEntry; clipped: boolean } {
  if (entry.text.length <= LIVE_ENTRY_CHARS) return { entry, clipped: false };
  return { entry: { ...entry, text: textTail(entry.text, LIVE_ENTRY_CHARS) }, clipped: true };
}

export function clipLiveOutput(entries: TranscriptEntry[]): LiveOutput {
  let clipped = false;
  const capped = entries.map((entry) => {
    const next = clipEntry(entry);
    if (next.clipped) clipped = true;
    return next.entry;
  });
  let start = 0;
  let chars = capped.reduce((sum, entry) => sum + entry.text.length, 0);
  while (
    start < capped.length - 1 &&
    (capped.length - start > LIVE_MAX_ENTRIES || chars > LIVE_MAX_CHARS)
  ) {
    chars -= capped[start]?.text.length ?? 0;
    start += 1;
    clipped = true;
  }
  if (capped.length - start > LIVE_MAX_ENTRIES) clipped = true;
  return { entries: capped.slice(start, start + LIVE_MAX_ENTRIES), clipped };
}

function toolIdsFromContent(content: unknown, ids: string[]): void {
  for (const raw of asArray(content)) {
    const part = asRecord(raw);
    const type = asString(part?.type);
    if (type === "tool_use" || type === "server_tool_use") ids.push(asString(part?.id));
  }
}

function toolIdsFromMessage(raw: unknown, ids: string[]): void {
  const message = asRecord(raw);
  if (!message) return;
  if (asString(message.type) === "function_call") {
    ids.push(asString(message.call_id) || asString(message.id));
    return;
  }
  toolIdsFromContent(message.content, ids);
  for (const rawCall of asArray(message.tool_calls)) {
    const call = asRecord(rawCall);
    if (asRecord(call?.function)) ids.push(asString(call?.id));
  }
}

function toolCallIds(response: unknown): string[] {
  const body = asRecord(response);
  if (!body) return [];
  const ids: string[] = [];
  for (const raw of asArray(body.choices)) {
    const choice = asRecord(raw);
    if (!choice || typeof choice.text === "string") continue;
    toolIdsFromMessage({ role: "assistant", ...(asRecord(choice.message) ?? {}) }, ids);
  }
  if (body.type === "message" || (asString(body.role) === "assistant" && Array.isArray(body.content))) {
    toolIdsFromContent(body.content, ids);
  }
  for (const item of asArray(body.output)) {
    const rec = asRecord(item);
    if (rec && asString(rec.type) === "message") toolIdsFromContent(rec.content, ids);
    else toolIdsFromMessage(item, ids);
  }
  return ids;
}

function withCallIds(response: unknown, entries: TranscriptEntry[]): TranscriptEntry[] {
  const ids = toolCallIds(response);
  let index = 0;
  return entries.map((entry) => {
    if (entry.kind !== "tool_call" || entry.callId) return entry;
    const callId = ids[index++] ?? "";
    return callId ? { ...entry, callId } : entry;
  });
}

export function liveOutputFromResponse(response: unknown): LiveOutput {
  return clipLiveOutput(withCallIds(response, responseTranscript(response)));
}
