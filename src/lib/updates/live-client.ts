import { LIVE_STALE_MS } from "@/lib/updates/build-change";
import { applyLiveEvent, LIVE_TOPICS } from "@/lib/updates/live-events";
import type { LiveTopic, LiveTopicValues } from "@/types/live";
import type { LiveLink } from "@/types/updates";

type LiveDiagnostics = {
  link: LiveLink | "unsupported";
  lastUsageAt: number | null;
  lastHeartbeatAt: number | null;
  heartbeatDelayMs: number | null;
  disconnects: number;
  lastDisconnectAt: number | null;
  lastOverviewPollAt: number | null;
  lastVersionPollAt: number | null;
};

const initialDiagnostics: LiveDiagnostics = {
  link: "connecting",
  lastUsageAt: null,
  lastHeartbeatAt: null,
  heartbeatDelayMs: null,
  disconnects: 0,
  lastDisconnectAt: null,
  lastOverviewPollAt: null,
  lastVersionPollAt: null,
};

type LiveStore = {
  counts: Map<LiveTopic, number>;
  values: Partial<{ [T in LiveTopic]: LiveTopicValues[T] }>;
  listeners: Set<() => void>;
  topicListeners: Set<() => void>;
  diagnostics: LiveDiagnostics;
};

const store: LiveStore = {
  counts: new Map(),
  values: {},
  listeners: new Set(),
  topicListeners: new Set(),
  diagnostics: initialDiagnostics,
};

function emit(): void {
  for (const listener of [...store.listeners]) listener();
}

function topicsChanged(): void {
  for (const listener of [...store.topicListeners]) listener();
}

export function wantedLiveTopics(): LiveTopic[] {
  return LIVE_TOPICS.filter((topic) => (store.counts.get(topic) ?? 0) > 0);
}

export function onWantedLiveTopics(listener: () => void): () => void {
  store.topicListeners.add(listener);
  return () => {
    store.topicListeners.delete(listener);
  };
}

export function watchLiveTopic(topic: LiveTopic, onChange: () => void): () => void {
  const before = store.counts.get(topic) ?? 0;
  store.counts.set(topic, before + 1);
  store.listeners.add(onChange);
  if (before === 0) topicsChanged();
  return () => {
    store.listeners.delete(onChange);
    const left = (store.counts.get(topic) ?? 1) - 1;
    if (left > 0) {
      store.counts.set(topic, left);
      return;
    }
    store.counts.delete(topic);
    delete store.values[topic];
    topicsChanged();
  };
}

export function liveTopicValue<T extends LiveTopic>(topic: T): LiveTopicValues[T] | null {
  return (store.values[topic] as LiveTopicValues[T] | undefined) ?? null;
}

export function receiveLiveEvent<T extends LiveTopic>(topic: T, data: unknown): void {
  if (!store.counts.get(topic)) return;
  const previous = liveTopicValue(topic);
  const next = applyLiveEvent(topic, previous, data);
  if (next === previous) return;
  if (next === null) delete store.values[topic];
  else (store.values as Record<LiveTopic, unknown>)[topic] = next;
  if (topic === "usage") store.diagnostics = { ...store.diagnostics, lastUsageAt: next ? Date.now() : null };
  emit();
}

export function liveLink(): LiveDiagnostics["link"] {
  return store.diagnostics.link;
}

export function liveDiagnostics(): LiveDiagnostics {
  return store.diagnostics;
}

export function serverLiveDiagnostics(): LiveDiagnostics {
  return initialDiagnostics;
}

function updateDiagnostics(patch: Partial<LiveDiagnostics>): void {
  store.diagnostics = { ...store.diagnostics, ...patch };
  emit();
}

export function setLiveLink(link: LiveDiagnostics["link"]): void {
  const previous = store.diagnostics;
  if (previous.link === link) return;
  if (link === "lost" && previous.link === "open") {
    updateDiagnostics({ link, disconnects: previous.disconnects + 1, lastDisconnectAt: Date.now() });
  } else {
    updateDiagnostics({ link });
  }
}

export function recordFallbackPoll(target: "overview" | "version"): void {
  const now = Date.now();
  updateDiagnostics(target === "overview" ? { lastOverviewPollAt: now } : { lastVersionPollAt: now });
}

export function watchLiveLink(onChange: () => void): () => void {
  store.listeners.add(onChange);
  return () => {
    store.listeners.delete(onChange);
  };
}

const heartbeatListeners = new Set<() => void>();

export function receiveLiveHeartbeat(sentAt?: number): void {
  const now = Date.now();
  const valid = sentAt !== undefined && Number.isSafeInteger(sentAt) && sentAt > 0 && sentAt <= now;
  updateDiagnostics({ lastHeartbeatAt: now, heartbeatDelayMs: valid ? now - sentAt : null });
  for (const listener of [...heartbeatListeners]) listener();
}

export type LiveTestResult = "ok" | "heartbeatOnly" | "missingUsage" | "timeout";

export function testLiveUpdates(checkUsage: boolean, finish: (result: LiveTestResult) => void): () => void {
  const previous = liveTopicValue("usage");
  let received = false;
  let heartbeat = false;
  const stopUsage = checkUsage
    ? watchLiveTopic("usage", () => {
        const current = liveTopicValue("usage");
        received = current !== null && current !== previous;
      })
    : null;

  function stop() {
    if (!heartbeatListeners.delete(onHeartbeat)) return;
    clearTimeout(timer);
    stopUsage?.();
  }

  function onHeartbeat() {
    heartbeat = true;
    if (checkUsage && !received) return;
    stop();
    finish(checkUsage ? "ok" : "heartbeatOnly");
  }

  const timer = setTimeout(() => {
    stop();
    finish(heartbeat && !received ? "missingUsage" : "timeout");
  }, LIVE_STALE_MS);
  heartbeatListeners.add(onHeartbeat);
  return stop;
}
