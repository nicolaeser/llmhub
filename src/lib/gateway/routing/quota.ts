import type { KickoffReset, LimitWindow, SubscriptionLimits } from "@/types/providers";

const FULL_PERCENT = 100;
const UNKNOWN_PRESSURE = 50;
export const KICKOFF_RESET_GRACE_MS = 30_000;
export const KICKOFF_IDLE_RETRY_MS = 60 * 60_000;
export const KICKOFF_UNSTARTED_SLACK_MS = 2 * 60_000;
export const CEILING_RECHECK_MS = 3 * 60_000;

function normalized(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function scopeApplies(windowScope: string, model: string, exact = false): boolean {
  if (!windowScope) return true;
  const scope = normalized(windowScope);
  if (!scope.length) return false;
  return exact ? normalized(model) === scope : normalized(model).includes(scope);
}

export function isAccountBucket(window: LimitWindow): boolean {
  return Boolean(window.accountBucket);
}

function applies(window: LimitWindow, model: string): boolean {
  return !isAccountBucket(window) && scopeApplies(window.scope, model, window.exactScope);
}

function liveWindows(limits: SubscriptionLimits, model: string, now: number): LimitWindow[] {
  return limits.windows
    .filter((window) => applies(window, model))
    .map((window) => {
      const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
      if (Number.isFinite(resetsAt) && resetsAt <= now) return { ...window, usedPercent: 0, limitReached: false };
      return window;
    });
}

export function quotaExhausted(limits: SubscriptionLimits | null, model: string, now = Date.now()): boolean {
  if (!limits) return false;
  return liveWindows(limits, model, now).some((window) => window.limitReached || window.usedPercent >= FULL_PERCENT);
}

export function hasExhaustedQuota(limits: SubscriptionLimits | null, now = Date.now()): boolean {
  if (!limits) return false;
  return limits.windows.some((window) => {
    if (isAccountBucket(window)) return false;
    const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    if (Number.isFinite(resetsAt) && resetsAt <= now) return false;
    return window.limitReached || window.usedPercent >= FULL_PERCENT;
  });
}

export function quotaPressure(limits: SubscriptionLimits | null, model: string, now = Date.now()): number {
  if (!limits) return UNKNOWN_PRESSURE;
  const windows = liveWindows(limits, model, now);
  if (!windows.length) return UNKNOWN_PRESSURE;
  return Math.max(...windows.map((window) => window.usedPercent));
}

export function quotaBottleneckReset(limits: SubscriptionLimits | null, model: string, now = Date.now()): number {
  if (!limits) return Infinity;
  const windows = liveWindows(limits, model, now).filter((window) => window.resetsAt);
  if (!windows.length) return Infinity;
  const top = Math.max(...windows.map((window) => window.usedPercent));
  const resets = windows
    .filter((window) => window.usedPercent === top)
    .map((window) => Date.parse(window.resetsAt!))
    .filter((time) => Number.isFinite(time));
  return resets.length ? Math.min(...resets) : Infinity;
}

export function ceilingReset(
  limits: SubscriptionLimits | null,
  model: string,
  ceiling: number,
  now = Date.now(),
): number | null | undefined {
  if (!limits || ceiling >= FULL_PERCENT) return undefined;
  const held = liveWindows(limits, model, now).filter((window) => window.limitReached || window.usedPercent >= ceiling);
  if (!held.length) return undefined;
  const resets = held.map((window) => (window.resetsAt ? Date.parse(window.resetsAt) : NaN));
  return resets.some((time) => !Number.isFinite(time)) ? null : Math.max(...resets);
}

export function ceilingHoldUntil(
  limits: SubscriptionLimits | null,
  model: string,
  ceiling: number,
  now = Date.now(),
): number | null {
  if (quotaExhausted(limits, model, now)) return null;
  const reset = ceilingReset(limits, model, ceiling, now);
  if (reset === undefined) return null;
  return reset ?? now + CEILING_RECHECK_MS;
}

function overCeiling(window: LimitWindow, ceiling: number): boolean {
  return !isAccountBucket(window) && !window.limitReached && window.usedPercent >= ceiling;
}

export function cappedLimits(limits: SubscriptionLimits, ceiling: number): SubscriptionLimits {
  if (ceiling >= FULL_PERCENT || !limits.windows.some((window) => overCeiling(window, ceiling))) return limits;
  return {
    ...limits,
    windows: limits.windows.map((window) => (overCeiling(window, ceiling) ? { ...window, limitReached: true } : window)),
  };
}

export function latestRecovery(limits: SubscriptionLimits | null, now = Date.now()): number | null {
  return modelRecoveryAt(limits, "", now);
}

export function modelRecoveryAt(limits: SubscriptionLimits | null, model: string, now = Date.now()): number | null {
  if (!limits) return null;
  const exhausted = liveWindows(limits, model, now).filter(
    (window) => window.limitReached || window.usedPercent >= FULL_PERCENT,
  );
  if (!exhausted.length) return null;
  const resets = exhausted.map((window) => (window.resetsAt ? Date.parse(window.resetsAt) : NaN));
  if (resets.some((time) => !Number.isFinite(time))) return null;
  return Math.max(...resets);
}

export function accountRecoveryAt(limits: SubscriptionLimits | null, now = Date.now()): number | null {
  const planWide = latestRecovery(limits, now);
  if (planWide !== null) return planWide;
  if (!limits) return null;
  const scopedExhausted = limits.windows.filter((window) => {
    if (!window.scope || isAccountBucket(window)) return false;
    const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    if (Number.isFinite(reset) && reset <= now) return false;
    return (window.limitReached || window.usedPercent >= FULL_PERCENT) && Number.isFinite(reset) && reset > now;
  });
  if (!scopedExhausted.length) return null;
  const resets = scopedExhausted.map((window) => Date.parse(window.resetsAt!));
  return Math.min(...resets);
}

function readTime(value: string | undefined): number {
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : -Infinity;
}

function notStarted(window: LimitWindow, reset: number, readAt: number): boolean {
  if (window.scope || window.usedPercent !== 0 || window.limitReached) return false;
  if (!Number.isFinite(reset)) return true;
  if (!Number.isFinite(readAt) || window.windowSeconds <= 0) return false;
  return reset - readAt >= window.windowSeconds * 1000 - KICKOFF_UNSTARTED_SLACK_MS;
}

type KickoffOptions = { kickoffResets?: KickoffReset[]; probeSession?: boolean };

export type KickoffSchedule = {
  reason: "missing" | "limited" | "due" | "grace" | "recent" | "running" | "traffic";
  nextAt: number | null;
};

export function windowKickoffSchedule(
  limits: SubscriptionLimits | null,
  model: string,
  lastKickoff: number | null,
  now: number,
  options: KickoffOptions = {},
): KickoffSchedule {
  if (!limits) return { reason: "missing", nextAt: null };
  if (quotaExhausted(limits, model, now)) {
    const recovery = modelRecoveryAt(limits, model, now);
    return { reason: "limited", nextAt: recovery === null ? null : recovery + KICKOFF_RESET_GRACE_MS };
  }
  const observed = readTime(limits.observedAt);
  const since = Math.max(lastKickoff ?? -Infinity, observed);
  const readAt = readTime(limits.fetchedAt);
  let idle = options.probeSession === true;
  let pending = Infinity;
  let upcoming = Infinity;
  for (const window of limits.windows) {
    if (!applies(window, model)) continue;
    const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    if (reset <= now) {
      if (reset > since) pending = Math.min(pending, reset);
    } else {
      if (reset > since) upcoming = Math.min(upcoming, reset);
      if (notStarted(window, reset, readAt)) idle = true;
    }
  }
  for (const reset of options.kickoffResets ?? []) {
    if (reset.at > since && reset.at <= now && scopeApplies(reset.scope, model, reset.exactScope)) {
      pending = Math.min(pending, reset.at);
    }
  }
  if (Number.isFinite(pending)) {
    const nextAt = pending + KICKOFF_RESET_GRACE_MS;
    return { reason: nextAt <= now ? "due" : "grace", nextAt };
  }
  const nextAt = Number.isFinite(upcoming) ? upcoming + KICKOFF_RESET_GRACE_MS : null;
  if (!idle || observed > readAt) return { reason: observed > readAt ? "traffic" : "running", nextAt };
  const retry = lastKickoff === null ? now : lastKickoff + KICKOFF_IDLE_RETRY_MS;
  if (retry <= now) return { reason: "due", nextAt: now };
  return { reason: "recent", nextAt: Math.min(retry, nextAt ?? Infinity) };
}

export function windowKickoffDue(
  limits: SubscriptionLimits | null,
  model: string,
  lastKickoff: number | null,
  now = Date.now(),
  options: KickoffOptions = {},
): boolean {
  return windowKickoffSchedule(limits, model, lastKickoff, now, options).reason === "due";
}
