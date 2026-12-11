import {
  CLAUDE_MODEL_LIMIT_KEY,
  CLAUDE_MODEL_LIMIT_SCOPE,
  CLAUDE_WEEK_SECONDS,
  isModelLimitWindow,
  sessionEvidence,
} from "@/lib/gateway/upstreams/claude-usage";
import type { LimitWindow, SubscriptionLimits } from "@/types/providers";

const UNIFIED_PREFIX = "anthropic-ratelimit-unified";
const OBSERVED_WINDOWS = [
  { claim: "five_hour", key: "5h", windowSeconds: 5 * 3_600 },
  { claim: "seven_day", key: "7d", windowSeconds: 7 * 86_400 },
] as const;
const MODEL_WINDOW = { claim: "seven_day_overage_included", key: "7d_oi" } as const;
const CODEX_PREFIX = "x-codex";
const CODEX_SLOTS = ["primary", "secondary"] as const;
const UNIFIED_STATUSES =["allowed", "allowed_warning", "rejected"] as const;
const MAX_UTILIZATION = 1.5;
const FULL_PERCENT = 100;
const SECONDS_EPOCH_LIMIT = 100_000_000_000;
const USAGE_STEP = 1;
const RESET_DRIFT_MS = 60_000;
const DECIMAL = /^\d+(?:\.\d+)?$/;

type UnifiedStatus = (typeof UNIFIED_STATUSES)[number];

function unified(headers: Headers, name: string): string {
  return headers.get(`${UNIFIED_PREFIX}-${name}`)?.trim() ?? "";
}

function unifiedStatus(value: string): UnifiedStatus | null {
  return UNIFIED_STATUSES.find((status) => status === value) ?? null;
}

function usedPercent(value: string): number | null {
  if (!DECIMAL.test(value)) return null;
  const fraction = Number(value);
  if (!Number.isFinite(fraction) || fraction > MAX_UTILIZATION) return null;
  return Math.min(FULL_PERCENT, Math.round(fraction * FULL_PERCENT * 10) / 10);
}

function resetTime(value: string): number | null {
  if (!value) return null;
  const numeric = DECIMAL.test(value);
  const at = numeric ? Number(value) : Date.parse(value);
  if (!Number.isFinite(at) || at <= 0) return null;
  return Math.round(numeric && at < SECONDS_EPOCH_LIMIT ? at * 1000 : at);
}

export function claudeHeaderWindows(headers: Headers): LimitWindow[] {
  const rejected = unifiedStatus(unified(headers, "status")) === "rejected";
  const claim = unified(headers, "representative-claim");
  const claimReset = resetTime(unified(headers, "reset"));
  const windows: LimitWindow[] = [];
  for (const spec of OBSERVED_WINDOWS) {
    const used = usedPercent(unified(headers, `${spec.key}-utilization`));
    const claimed = claim === spec.claim;
    const denied = unifiedStatus(unified(headers, `${spec.key}-status`)) === "rejected" || (rejected && claimed);
    if (used === null && !denied) continue;
    const percent = used ?? FULL_PERCENT;
    const reset = resetTime(unified(headers, `${spec.key}-reset`)) ?? (claimed ? claimReset : null);
    windows.push({
      scope: "",
      usedPercent: percent,
      windowSeconds: spec.windowSeconds,
      resetsAt: reset === null ? null : new Date(reset).toISOString(),
      limitReached: denied || percent >= FULL_PERCENT,
    });
  }
  return windows;
}

export function claudeSessionEvidence(headers: Headers, windows: LimitWindow[]): boolean | undefined {
  if (
    unified(headers, "representative-claim") === "five_hour" ||
    unifiedStatus(unified(headers, "5h-status")) ||
    resetTime(unified(headers, "5h-reset")) !== null
  ) return true;
  return sessionEvidence(windows);
}

function codexPercent(value: string): number | null {
  if (!DECIMAL.test(value)) return null;
  const percent = Number(value);
  return Number.isFinite(percent) ? Math.min(FULL_PERCENT, percent) : null;
}

function codexReset(headers: Headers, slot: string, now: number): number | null {
  const at = resetTime(headers.get(`${CODEX_PREFIX}-${slot}-reset-at`)?.trim() ?? "");
  if (at !== null) return at;
  const after = headers.get(`${CODEX_PREFIX}-${slot}-reset-after-seconds`)?.trim() ?? "";
  return DECIMAL.test(after) ? now + Math.round(Number(after) * 1000) : null;
}

export function codexHeaderWindows(headers: Headers, now: number): LimitWindow[] {
  const windows: LimitWindow[] = [];
  for (const slot of CODEX_SLOTS) {
    const used = codexPercent(headers.get(`${CODEX_PREFIX}-${slot}-used-percent`)?.trim() ?? "");
    const minutes = Number(headers.get(`${CODEX_PREFIX}-${slot}-window-minutes`)?.trim() ?? "");
    if (used === null || !Number.isInteger(minutes) || minutes <= 0) continue;
    const reset = codexReset(headers, slot, now);
    windows.push({
      scope: "",
      usedPercent: used,
      windowSeconds: minutes * 60,
      resetsAt: reset === null ? null : new Date(reset).toISOString(),
      limitReached: used >= FULL_PERCENT,
    });
  }
  return windows;
}

function modelRejected(headers: Headers): boolean {
  if (unifiedStatus(unified(headers, "status")) !== "rejected") return false;
  const claim = unified(headers, "representative-claim");
  if (claim) return claim === MODEL_WINDOW.claim;
  return unifiedStatus(unified(headers, `${MODEL_WINDOW.key}-status`)) === "rejected";
}

function modelReset(headers: Headers, claimed: boolean): number | null {
  return resetTime(unified(headers, `${MODEL_WINDOW.key}-reset`)) ?? (claimed ? resetTime(unified(headers, "reset")) : null);
}

export function claudeModelLimitReached(headers: Headers): LimitWindow | null {
  const claimed = modelRejected(headers);
  if (!claimed && unifiedStatus(unified(headers, `${MODEL_WINDOW.key}-status`)) !== "rejected") return null;
  const reset = modelReset(headers, claimed);
  return {
    key: CLAUDE_MODEL_LIMIT_KEY,
    scope: CLAUDE_MODEL_LIMIT_SCOPE,
    usedPercent: FULL_PERCENT,
    windowSeconds: CLAUDE_WEEK_SECONDS,
    resetsAt: reset === null ? null : new Date(reset).toISOString(),
    limitReached: true,
  };
}

export function claudeRejectionReset(headers: Headers, now: number): number | null {
  const overall = unifiedStatus(unified(headers, "status"));
  const claim = unified(headers, "representative-claim");
  const windows = OBSERVED_WINDOWS.map((spec) => ({ spec, status: unifiedStatus(unified(headers, `${spec.key}-status`)) }));
  const rejected = windows.filter((window) => window.status === "rejected");
  const anyAllowed = windows.some((window) => window.status === "allowed" || window.status === "allowed_warning");
  const unreported = !overall && windows.every((window) => window.status === null);
  const claimRejected =
    overall === "rejected" && (OBSERVED_WINDOWS.some((spec) => spec.claim === claim) || !anyAllowed);
  if (!rejected.length && !claimRejected && !unreported) {
    const reset = modelRejected(headers) ? modelReset(headers, true) : null;
    return reset !== null && reset > now ? reset : null;
  }
  const resets = [
    ...rejected.map((window) => resetTime(unified(headers, `${window.spec.key}-reset`))),
    resetTime(unified(headers, "reset")),
  ].filter((at): at is number => at !== null && at > now);
  return resets.length ? Math.max(...resets) : null;
}

export function isObservedWindow(window: LimitWindow): boolean {
  return !window.scope;
}

function sameWindow(a: LimitWindow, b: LimitWindow): boolean {
  return a.scope === b.scope && a.windowSeconds === b.windowSeconds;
}

function resetMs(window: LimitWindow): number | null {
  const at = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  return Number.isFinite(at) ? at : null;
}

function sameReading(a: LimitWindow, b: LimitWindow): boolean {
  return (
    sameWindow(a, b) && a.usedPercent === b.usedPercent && a.resetsAt === b.resetsAt && a.limitReached === b.limitReached
  );
}

export function observedWindowsSince(before: LimitWindow[], after: LimitWindow[]): LimitWindow[] {
  return after.filter((window) => isObservedWindow(window) && !before.some((item) => sameReading(item, window)));
}

export function planChanged(before: SubscriptionLimits | null, after: SubscriptionLimits | null): boolean {
  return Boolean(before?.plan && after?.plan && before.plan !== after.plan);
}

export function observedWindowsBefore(previous: LimitWindow[], fetched: LimitWindow[], now: number): LimitWindow[] {
  return previous.filter((window) => {
    if (!isObservedWindow(window) || fetched.some((item) => sameWindow(item, window))) return false;
    const reset = resetMs(window);
    return reset === null || reset > now;
  });
}

function withKnownReset(next: LimitWindow, prior: LimitWindow, at: number): LimitWindow {
  if (next.resetsAt !== null) return next;
  const reset = resetMs(prior);
  return reset !== null && reset > at ? { ...next, resetsAt: prior.resetsAt } : next;
}

export function withObservedWindows(limits: SubscriptionLimits, observed: LimitWindow[], at: number): SubscriptionLimits {
  const pending = [...observed];
  const windows = limits.windows.map((window) => {
    const index = isObservedWindow(window) ? pending.findIndex((item) => sameWindow(item, window)) : -1;
    if (index < 0) return window;
    const [next] = pending.splice(index, 1);
    return withKnownReset(window.key === undefined ? next! : { ...next!, key: window.key }, window, at);
  });
  return { ...limits, windows: [...pending, ...windows], observedAt: new Date(at).toISOString() };
}

function resetAhead(window: LimitWindow, now: number): boolean {
  const reset = resetMs(window);
  return reset === null || reset > now;
}

export function withModelLimitReached(
  limits: SubscriptionLimits,
  reached: LimitWindow,
  now: number,
): SubscriptionLimits | null {
  const index = limits.windows.findIndex(isModelLimitWindow);
  const prior = index < 0 ? null : limits.windows[index]!;
  if (prior?.limitReached && resetAhead(prior, now) && (reached.resetsAt === null || !resetMoved(prior, reached))) {
    return null;
  }
  const marked = prior
    ? withKnownReset({ ...prior, usedPercent: FULL_PERCENT, limitReached: true, resetsAt: reached.resetsAt }, prior, now)
    : reached;
  const windows = index < 0 ? [...limits.windows, marked] : limits.windows.map((window, at) => (at === index ? marked : window));
  return { ...limits, windows };
}

export function observedFlipped(before: LimitWindow[], after: LimitWindow[]): boolean {
  return after.some((window) => {
    const prior = before.find((item) => sameWindow(item, window));
    return !prior || prior.limitReached !== window.limitReached;
  });
}

function resetMoved(a: LimitWindow, b: LimitWindow): boolean {
  const left = resetMs(a);
  const right = resetMs(b);
  if (left === null || right === null) return left !== right;
  return Math.abs(left - right) > RESET_DRIFT_MS;
}

export function observedChanged(before: LimitWindow[], after: LimitWindow[]): boolean {
  if (observedFlipped(before, after)) return true;
  return after.some((window) => {
    const prior = before.find((item) => sameWindow(item, window));
    return !prior || Math.abs(prior.usedPercent - window.usedPercent) >= USAGE_STEP || resetMoved(prior, window);
  });
}

function timeOf(value: string | undefined): number {
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : -Infinity;
}

export function observedTime(limits: SubscriptionLimits): number {
  return timeOf(limits.observedAt);
}

export function limitsUpdatedAt(limits: SubscriptionLimits): number {
  return Math.max(timeOf(limits.fetchedAt), observedTime(limits));
}

export function updatedFromTraffic(limits: SubscriptionLimits): boolean {
  return observedTime(limits) > timeOf(limits.fetchedAt);
}

export function newestLimits(current: SubscriptionLimits, incoming: SubscriptionLimits): SubscriptionLimits {
  const base = timeOf(incoming.fetchedAt) >= timeOf(current.fetchedAt) ? incoming : current;
  const other = base === incoming ? current : incoming;
  const observed = observedTime(other);
  if (observed <= limitsUpdatedAt(base) || planChanged(other, base)) return base;
  return withObservedWindows(base, other.windows.filter(isObservedWindow), observed);
}
