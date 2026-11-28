import "server-only";
import { randomUUID } from "node:crypto";
import { liveOutputFromResponse } from "@/lib/gateway/request-logs/live-output";
import { redactJSON } from "@/lib/gateway/safety/pii";
import type { Principal, RequestTrace } from "@/types/gateway";
import type { LiveOutput, RequestActivity, RequestActivityKind, RunningRequest } from "@/types/logs";

export const RUNNING_MAX_AGE_MS = 30 * 60_000;

export type RunningEntry = RunningRequest & {
  orgId: string;
  userId: string;
  sessionId: string;
  startedMs: number;
  live?: LiveOutput | null;
};

type TrackedRunning = RunningEntry & {
  liveJson?: string;
  liveAllowed: boolean;
  piiEntities: readonly string[] | null;
};

type ActivityListener = (activity: RequestActivity) => void;

type OutputListener = (entry: RunningEntry) => void;

type ActivityHub = {
  running: Map<string, TrackedRunning>;
  byTrace: WeakMap<RequestTrace, string>;
  listeners: Set<ActivityListener>;
  outputListeners?: Set<OutputListener>;
};

const holder = globalThis as typeof globalThis & { __llmhubRequestActivity?: ActivityHub };

function activityHub(): ActivityHub {
  holder.__llmhubRequestActivity ??= { running: new Map(), byTrace: new WeakMap(), listeners: new Set() };
  return holder.__llmhubRequestActivity;
}

function outputListenersOf(hub: ActivityHub): Set<OutputListener> {
  hub.outputListeners ??= new Set();
  return hub.outputListeners;
}

function emit(hub: ActivityHub, kind: RequestActivityKind, dims: Omit<RequestActivity, "kind">): void {
  const activity = { kind, ...dims };
  for (const listener of [...hub.listeners]) listener(activity);
}

function emitOutput(hub: ActivityHub, entry: RunningEntry): void {
  for (const listener of [...outputListenersOf(hub)]) listener(entry);
}

export function trackRequest(principal: Principal, request: { model: string; stream: boolean }, now = Date.now()): void {
  const trace = principal.trace;
  if (!trace) return;
  const hub = activityHub();
  if (hub.byTrace.has(trace)) return;
  const entry: TrackedRunning = {
    id: randomUUID(),
    startedAt: new Date(now).toISOString(),
    startedMs: now,
    model: request.model,
    endpoint: trace.endpoint,
    stream: request.stream,
    keyId: principal.key?.token_id ?? "",
    agent: principal.client?.agent ?? "",
    orgId: principal.orgId,
    userId: principal.userId,
    sessionId: principal.client?.session ?? "",
    output: "none",
    live: null,
    liveAllowed: !principal.system && principal.key?.log_content !== false,
    piiEntities: null,
  };
  hub.byTrace.set(trace, entry.id);
  hub.running.set(entry.id, entry);
  emit(hub, "start", entry);
}

export function isTrackedRequest(trace: RequestTrace | undefined): boolean {
  if (!trace) return false;
  const hub = holder.__llmhubRequestActivity;
  const id = hub?.byTrace.get(trace);
  return Boolean(id && hub?.running.has(id));
}

export function setRequestLivePolicy(
  trace: RequestTrace | undefined,
  policy: { allowed: boolean; piiEntities: readonly string[] | null },
): void {
  if (!trace) return;
  const hub = holder.__llmhubRequestActivity;
  const id = hub?.byTrace.get(trace);
  const entry = id ? hub?.running.get(id) : undefined;
  if (!entry) return;
  entry.liveAllowed = entry.liveAllowed && policy.allowed;
  entry.piiEntities = policy.piiEntities;
  if (!entry.liveAllowed && (entry.output !== "none" || entry.live)) {
    entry.live = null;
    entry.liveJson = undefined;
    entry.output = "none";
    emitOutput(hub!, entry);
  }
}

export const LIVE_NOTE_GAP_MS = 200;

export function noteStreamOutput(
  trace: RequestTrace | undefined,
  response: unknown,
  pace: { at: number },
  force = false,
): void {
  const now = Date.now();
  if (!force && now - pace.at < LIVE_NOTE_GAP_MS) return;
  pace.at = now;
  noteRequestOutput(trace, response);
}

export function noteRequestOutput(trace: RequestTrace | undefined, response: unknown): void {
  if (!trace) return;
  const hub = activityHub();
  const id = hub.byTrace.get(trace);
  const entry = id ? hub.running.get(id) : undefined;
  if (!entry || !entry.liveAllowed) return;
  let live: LiveOutput;
  try {
    const safe = entry.piiEntities?.length ? redactJSON(response, [...entry.piiEntities]) : response;
    live = liveOutputFromResponse(safe);
  } catch {
    return;
  }
  if (!live.entries.length) return;
  const json = JSON.stringify(live);
  if (json === entry.liveJson) return;
  entry.liveJson = json;
  entry.live = live;
  entry.output = "live";
  emitOutput(hub, entry);
}

export function finishRequest(trace: RequestTrace | undefined): void {
  if (!trace) return;
  const hub = activityHub();
  const id = hub.byTrace.get(trace);
  if (!id) return;
  const entry = hub.running.get(id);
  hub.running.delete(id);
  if (entry) emit(hub, "finish", entry);
}

export function announceRequestLog(dims: Omit<RequestActivity, "kind">, trace: RequestTrace | undefined): void {
  const hub = activityHub();
  const id = trace ? hub.byTrace.get(trace) : undefined;
  if (id) hub.running.delete(id);
  emit(hub, "row", dims);
}

export function runningEntries(now = Date.now()): RunningEntry[] {
  const hub = holder.__llmhubRequestActivity;
  if (!hub) return [];
  const live: RunningEntry[] = [];
  for (const [id, entry] of hub.running) {
    if (now - entry.startedMs > RUNNING_MAX_AGE_MS) hub.running.delete(id);
    else live.push(entry);
  }
  return live;
}

export function watchRequestActivity(listener: ActivityListener): () => void {
  const hub = activityHub();
  hub.listeners.add(listener);
  return () => {
    hub.listeners.delete(listener);
  };
}

export function watchRequestOutput(listener: OutputListener): () => void {
  const hub = activityHub();
  const listeners = outputListenersOf(hub);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
