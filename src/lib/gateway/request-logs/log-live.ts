import { logFilterParams } from "@/lib/gateway/request-logs/request-log-query";
import type {
  KeyBudgetUsage,
  LiveKeyUsage,
  LiveLogRows,
  LiveOutput,
  LiveRunning,
  LogFilterValues,
  RequestActivity,
  RequestLogRow,
  RunningRequest,
  TranscriptEntry,
  TranscriptKind,
} from "@/types/logs";
import type { SpendScope } from "@/types/structure";

export const LOG_LIVE_URL = "/internal-api/logs/live";
export const LOG_LIVE_BACKFILL_MS = 10 * 60_000;

type ActivityDims = Omit<RequestActivity, "kind">;

export function liveSince(value: string | null | undefined, now: number): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(parsed)) return now;
  return Math.min(now, Math.max(now - LOG_LIVE_BACKFILL_MS, parsed));
}

export function logLiveUrl(filters: LogFilterValues, since: string | null): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(logFilterParams(filters))) {
    if (value !== null) params.set(name, value);
  }
  if (since) params.set("since", since);
  const query = params.toString();
  return query ? `${LOG_LIVE_URL}?${query}` : LOG_LIVE_URL;
}

export function activityMatches(filters: LogFilterValues, scope: SpendScope, dims: ActivityDims): boolean {
  if (scope.orgId && dims.orgId !== scope.orgId) return false;
  if (scope.userId && dims.userId !== scope.userId) return false;
  if (filters.keyId && dims.keyId !== filters.keyId) return false;
  if (filters.userId && dims.userId !== filters.userId) return false;
  return !filters.session || dims.sessionId === filters.session;
}

export function blocksRunning(
  filters: Pick<LogFilterValues, "status" | "pii" | "guardrail" | "guardrailHit" | "label" | "to">,
): boolean {
  return Boolean(filters.status || filters.pii || filters.guardrail || filters.guardrailHit || filters.label || filters.to);
}

export function runningMatches(
  filters: LogFilterValues,
  scope: SpendScope,
  entry: ActivityDims & Pick<RunningRequest, "model" | "endpoint">,
): boolean {
  if (blocksRunning(filters)) return false;
  if (filters.model && entry.model !== filters.model) return false;
  if (filters.requestedModel && entry.model !== filters.requestedModel) return false;
  if (filters.endpoint && !entry.endpoint.includes(filters.endpoint)) return false;
  return activityMatches(filters, scope, entry);
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function isRow(value: unknown): value is RequestLogRow {
  const row = record(value);
  return Boolean(row && typeof row.id === "string" && row.id && typeof row.createdAt === "string");
}

export function liveRowsOf(data: unknown): LiveLogRows | null {
  const event = record(data);
  if (!event || !Array.isArray(event.rows)) return null;
  return { rows: event.rows.filter(isRow), more: event.more === true };
}

function runningOf(value: unknown): RunningRequest | null {
  const item = record(value);
  const id = text(item?.id);
  const startedAt = text(item?.startedAt);
  if (!item || !id || !startedAt || !Number.isFinite(Date.parse(startedAt))) return null;
  const access = item.output;
  const output = access === "live" || access === "withheld" || access === "none" ? access : "none";
  return {
    id,
    startedAt,
    model: text(item.model) ?? "",
    endpoint: text(item.endpoint) ?? "",
    stream: item.stream === true,
    keyId: text(item.keyId) ?? "",
    userId: text(item.userId) ?? "",
    agent: text(item.agent) ?? "",
    sessionId: text(item.sessionId) ?? "",
    output,
  };
}

export function liveRunningOf(data: unknown): LiveRunning | null {
  const event = record(data);
  const at = finite(event?.at);
  if (!event || at === null || !Array.isArray(event.items)) return null;
  return { at, items: event.items.flatMap((item) => runningOf(item) ?? []) };
}

const TRANSCRIPT_KINDS = new Set<TranscriptKind>(["text", "reasoning", "tool_call", "tool_result", "media"]);

function transcriptKind(value: string): TranscriptKind | null {
  return TRANSCRIPT_KINDS.has(value as TranscriptKind) ? (value as TranscriptKind) : null;
}

function entryOf(value: unknown): TranscriptEntry | null {
  const item = record(value);
  const role = text(item?.role);
  const kind = text(item?.kind);
  const body = text(item?.text);
  const parsedKind = kind ? transcriptKind(kind) : null;
  if (!item || role === null || body === null || !parsedKind) return null;
  const name = text(item.name);
  const callId = text(item.callId);
  const url = text(item.url);
  const attachment = record(item.attachment);
  const attachmentId = text(attachment?.id);
  const contentType = text(attachment?.contentType);
  return {
    role,
    kind: parsedKind,
    text: body,
    ...(name ? { name } : {}),
    ...(callId ? { callId } : {}),
    ...(url ? { url } : {}),
    ...(attachment && attachmentId && contentType ? { attachment: { id: attachmentId, contentType } } : {}),
  };
}

export type LiveOutputEvent = LiveOutput & { id: string };

export function liveOutputOf(data: unknown): LiveOutputEvent | null {
  const event = record(data);
  const id = text(event?.id);
  if (!event || !id || !Array.isArray(event.entries)) return null;
  const entries = event.entries.flatMap((item) => entryOf(item) ?? []);
  if (event.entries.length > 0 && entries.length === 0) return null;
  return { id, entries, clipped: event.clipped === true };
}

export function retainLiveBuffer(
  buffer: Record<string, LiveOutput>,
  running: RunningRequest[],
): Record<string, LiveOutput> {
  const ids = new Set(running.filter((item) => item.output === "live").map((item) => item.id));
  let changed = false;
  const next: Record<string, LiveOutput> = {};
  for (const [id, value] of Object.entries(buffer)) {
    if (!ids.has(id)) {
      changed = true;
      continue;
    }
    next[id] = value;
  }
  return changed ? next : buffer;
}

export function projectLiveOutput(
  buffer: Record<string, LiveOutput>,
  running: RunningRequest[],
): Record<string, LiveOutput> {
  const next: Record<string, LiveOutput> = {};
  for (const item of running) {
    if (item.output !== "live") continue;
    const value = buffer[item.id];
    if (value) next[item.id] = value;
  }
  return next;
}

export function sameLiveOutput(left: Record<string, LiveOutput>, right: Record<string, LiveOutput>): boolean {
  const ids = Object.keys(left);
  if (ids.length !== Object.keys(right).length) return false;
  return ids.every((id) => left[id] === right[id]);
}

export function keyBudgetUsageOf(value: unknown): KeyBudgetUsage | null {
  const usage = record(value);
  const keyId = text(usage?.keyId);
  const spend = finite(usage?.spend);
  const maxBudget = finite(usage?.maxBudget);
  const boost = finite(usage?.boost);
  if (!usage || !keyId || spend === null || maxBudget === null || boost === null) return null;
  return {
    keyId,
    label: text(usage.label) ?? "",
    spend,
    maxBudget,
    boost,
    budgetDuration: text(usage.budgetDuration) ?? "",
    resetsAt: text(usage.resetsAt),
  };
}

export function liveKeyUsageOf(data: unknown): LiveKeyUsage | null {
  const event = record(data);
  const at = finite(event?.at);
  if (!event || at === null) return null;
  return { at, usage: keyBudgetUsageOf(event.usage) };
}

function newestFirst(a: RequestLogRow, b: RequestLogRow): number {
  return Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id);
}

export function mergeLiveRows(
  current: RequestLogRow[],
  incoming: RequestLogRow[],
  limit: number,
): { rows: RequestLogRow[]; added: number } {
  const known = new Set(current.map((row) => row.id));
  const fresh = incoming.filter((row, index) => !known.has(row.id) && incoming.findIndex((item) => item.id === row.id) === index);
  if (!fresh.length) return { rows: current, added: 0 };
  return { rows: [...fresh, ...current].sort(newestFirst).slice(0, limit), added: fresh.length };
}

export function usageRatio(usage: Pick<KeyBudgetUsage, "spend" | "maxBudget" | "boost">): number | null {
  const cap = usage.maxBudget > 0 ? usage.maxBudget + usage.boost : 0;
  return cap > 0 ? usage.spend / cap : null;
}
