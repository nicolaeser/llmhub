import { asNumber, asRecord, asString } from "@/lib/gateway/core";
import type { JsonMap } from "@/types/gateway";
import type { LimitWindow, SubscriptionLimits } from "@/types/providers";

export const CLAUDE_FIVE_HOUR_SECONDS = 5 * 3_600;
export const CLAUDE_WEEK_SECONDS = 7 * 86_400;
export const CLAUDE_MODEL_LIMIT_KEY = "iguana_necktie";
export const CLAUDE_MODEL_LIMIT_SCOPE = "Fable";
export const CLAUDE_SCOPED_LIMIT_KEY = "weekly_scoped";
export const CLAUDE_WINDOWS = [
  { key: "five_hour", kind: "session", scope: "", windowSeconds: CLAUDE_FIVE_HOUR_SECONDS },
  { key: "seven_day", kind: "weekly_all", scope: "", windowSeconds: CLAUDE_WEEK_SECONDS },
  { key: "seven_day_sonnet", scope: "Sonnet", windowSeconds: CLAUDE_WEEK_SECONDS },
  { key: "seven_day_opus", scope: "Opus", windowSeconds: CLAUDE_WEEK_SECONDS },
  { key: "seven_day_oauth_apps", scope: "OAuth apps", windowSeconds: CLAUDE_WEEK_SECONDS },
  { key: "seven_day_cowork", scope: "Cowork", windowSeconds: CLAUDE_WEEK_SECONDS },
  { key: CLAUDE_MODEL_LIMIT_KEY, scope: CLAUDE_MODEL_LIMIT_SCOPE, windowSeconds: CLAUDE_WEEK_SECONDS },
] as const;
const CLAUDE_CREDIT_POOL_SCOPE = "Cloud sessions";
const FULL_PERCENT = 100;

function percent(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(FULL_PERCENT, Math.max(0, value)) : null;
}

function claudeWindow(key: string, scope: string, windowSeconds: number, usage: JsonMap): LimitWindow {
  const usedPercent = Math.min(FULL_PERCENT, Math.max(0, asNumber(usage.utilization ?? usage.percent, 0)));
  const resetsAt = Date.parse(asString(usage.resets_at));
  return {
    key,
    scope,
    usedPercent,
    windowSeconds,
    resetsAt: Number.isFinite(resetsAt) ? new Date(resetsAt).toISOString() : null,
    limitReached: usedPercent >= FULL_PERCENT,
  };
}

export function claudeExtraUsage(raw: unknown): SubscriptionLimits["extraUsage"] {
  const extra = asRecord(raw);
  if (!extra || extra.is_enabled !== true) return null;
  const utilization = extra.utilization;
  return {
    usedCents: Math.max(0, asNumber(extra.used_credits, 0)),
    limitCents: Math.max(0, asNumber(extra.monthly_limit, 0)),
    percent: typeof utilization === "number" ? Math.min(FULL_PERCENT, Math.max(0, utilization)) : null,
  };
}

export function scopeKey(scope: string): string {
  return scope.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function isModelLimitScope(scope: string): boolean {
  return scopeKey(scope).startsWith(scopeKey(CLAUDE_MODEL_LIMIT_SCOPE));
}

function sameLimitScope(a: string, b: string): boolean {
  return scopeKey(a) === scopeKey(b) || (isModelLimitScope(a) && isModelLimitScope(b));
}

export function isModelLimitWindow(window: LimitWindow): boolean {
  if (window.windowSeconds <= 0) return false;
  return window.key === CLAUDE_MODEL_LIMIT_KEY || isModelLimitScope(window.scope);
}

function weeklyShares(payload: JsonMap): Map<number, { used: number | null; allowance: number | null }> {
  const shares = new Map<number, { used: number | null; allowance: number | null }>();
  for (const raw of Array.isArray(payload.weekly_scoped_shares) ? payload.weekly_scoped_shares : []) {
    const share = asRecord(raw);
    const index = share?.limit_index;
    if (!share || typeof index !== "number" || !Number.isInteger(index) || index < 0) continue;
    shares.set(index, {
      used: percent(share.used_percent_of_weekly),
      allowance: percent(share.allowance_percent_of_weekly),
    });
  }
  return shares;
}

function listedPlanUsage(limits: unknown[], kind: string): JsonMap | null {
  for (const raw of limits) {
    const limit = asRecord(raw);
    if (limit?.kind !== kind || limit.scope != null || limit.is_active === false) continue;
    const used = percent(limit.percent);
    if (used === null || (limit.resets_at !== null && !Number.isFinite(Date.parse(asString(limit.resets_at))))) continue;
    return { percent: used, resets_at: limit.resets_at };
  }
  return null;
}

export function claudeWindows(payload: JsonMap): LimitWindow[] {
  const windows: LimitWindow[] = [];
  const limits = Array.isArray(payload.limits) ? payload.limits : [];
  for (const spec of CLAUDE_WINDOWS) {
    const usage = asRecord(payload[spec.key]) ?? ("kind" in spec ? listedPlanUsage(limits, spec.kind) : null);
    if (!usage) continue;
    const creditPool = spec.key === CLAUDE_MODEL_LIMIT_KEY && usage.limit_dollars !== undefined;
    windows.push(
      claudeWindow(
        spec.key,
        creditPool ? CLAUDE_CREDIT_POOL_SCOPE : spec.scope,
        creditPool ? 0 : spec.windowSeconds,
        usage,
      ),
    );
  }
  const shares = weeklyShares(payload);
  limits.forEach((raw, index) => {
    const limit = asRecord(raw);
    const model = asString(asRecord(asRecord(limit?.scope)?.model)?.display_name);
    if (!limit || limit.kind !== CLAUDE_SCOPED_LIMIT_KEY || !model) return;
    let window = windows.find((item) => sameLimitScope(item.scope, model));
    if (!window) {
      if (typeof limit.percent !== "number") return;
      window = claudeWindow(CLAUDE_SCOPED_LIMIT_KEY, model, CLAUDE_WEEK_SECONDS, limit);
      windows.push(window);
    }
    const share = shares.get(index);
    if (share?.used !== null && share?.used !== undefined) window.usedPercentOfWeekly = share.used;
    if (share?.allowance !== null && share?.allowance !== undefined) window.allowancePercentOfWeekly = share.allowance;
  });
  return windows;
}

function planWindow(window: LimitWindow, windowSeconds: number): boolean {
  return !window.scope && !window.accountBucket && window.windowSeconds === windowSeconds;
}

export function isSessionWindow(window: LimitWindow): boolean {
  return planWindow(window, CLAUDE_FIVE_HOUR_SECONDS);
}

function isWeekWindow(window: LimitWindow): boolean {
  return planWindow(window, CLAUDE_WEEK_SECONDS);
}

function resetAfter(window: LimitWindow, now: number): boolean {
  const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  return Number.isFinite(reset) && reset > now;
}

export function sessionMayBeIdle(limits: SubscriptionLimits): boolean {
  return limits.sessionWindow !== false && !limits.windows.some(isSessionWindow);
}

export function withKnownSession(fetched: SubscriptionLimits, previous: SubscriptionLimits | null): SubscriptionLimits {
  const known = previous?.sessionWindow;
  if (known === undefined) return fetched;
  const idle = known && !fetched.windows.some(isSessionWindow) && fetched.windows.some(isWeekWindow);
  if (!idle) return { ...fetched, sessionWindow: known };
  const unstarted = claudeWindow("five_hour", "", CLAUDE_FIVE_HOUR_SECONDS, {});
  return { ...fetched, sessionWindow: known, windows: [unstarted, ...fetched.windows] };
}

export function sessionEvidence(observed: LimitWindow[]): boolean | undefined {
  if (observed.some(isSessionWindow)) return true;
  return observed.some(isWeekWindow) ? false : undefined;
}

export function withSessionEvidence(
  limits: SubscriptionLimits,
  evidence: boolean | undefined,
  now: number,
): SubscriptionLimits {
  if (evidence === undefined) return limits;
  if (evidence) return limits.sessionWindow === true ? limits : { ...limits, sessionWindow: true };
  const session = limits.windows.filter(isSessionWindow);
  if (session.some((window) => resetAfter(window, now))) return limits;
  if (limits.sessionWindow === false && !session.length) return limits;
  return { ...limits, sessionWindow: false, windows: limits.windows.filter((window) => !isSessionWindow(window)) };
}
