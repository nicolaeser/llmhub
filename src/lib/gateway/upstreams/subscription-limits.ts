import "server-only";
import db from "@/lib/db/prisma";
import { atomic } from "@/lib/db/sql";
import { antigravityLimits } from "@/lib/gateway/upstreams/antigravity";
import { fetchAvailableModels, fetchQuotaSummary } from "@/lib/gateway/upstreams/antigravity-api";
import { antigravityQuotaBuckets } from "@/lib/gateway/upstreams/antigravity-quota";
import { reportsLimits } from "@/lib/gateway/upstreams/provider-kinds";
import { CLAUDE_OAUTH_BETAS } from "@/lib/gateway/upstreams/claude";
import { claudeExtraUsage, claudeWindows } from "@/lib/gateway/upstreams/claude-usage";
import { CODEX_USAGE_URL } from "@/lib/gateway/upstreams/codex";
import { devinLimits } from "@/lib/gateway/upstreams/devin-account";
import { devinStatusReply, readDevinStatus } from "@/lib/gateway/upstreams/devin-api";
import { kimiLimits, kimiUsageUrl } from "@/lib/gateway/upstreams/kimi";
import { museModelsUrl } from "@/lib/gateway/upstreams/muse";
import { asNumber, asRecord, asString } from "@/lib/gateway/core";
import { newestLimits } from "@/lib/gateway/upstreams/observed-limits";
import { providerAuth, sessionAuth } from "@/lib/gateway/upstreams/credentials";
import { antigravityPlanOf, claudeProfilePlan } from "@/lib/gateway/upstreams/subscription-sign-in";
import { GateError } from "@/lib/gateway/errors";
import { retryAfterMs } from "@/lib/gateway/upstreams/reset-credits";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { notifyLive } from "@/lib/updates/live-topics";
import { readJsonOr } from "@/lib/utils/json";
import {
  XAI_BILLING_MONTHLY_URL,
  XAI_BILLING_WEEKLY_URL,
  XAI_SETTINGS_URL,
  xaiLimitHeaders,
  xaiLimits,
  xaiPlan,
} from "@/lib/gateway/upstreams/xai-limits";
import type { JsonMap } from "@/types/gateway";
import type {
  LimitAccount,
  LimitErrorCode,
  LimitFetchFailure,
  LimitWindow,
  SignInCheck,
  SignInKind,
  SignInSession,
  SubscriptionLimits,
  UpstreamAuth,
} from "@/types/providers";

const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const LIMITS_TIMEOUT_MS = 15_000;
const SUMMARY_REFUSED_STATUSES = new Set([403, 404]);
const SUMMARY_REFUSAL_MS = 60 * 60_000;
const summaryRefusedUntil = new Map<string, number>();
const PLAN_CHECK_MS = 60 * 60_000;
const planCheckedAt = new Map<string, number>();
const TOO_MANY_REQUESTS = 429;

const cache = new Map<string, SubscriptionLimits>();

export class LimitsFetchError extends Error {
  readonly retryAfterMs: number | null;

  constructor(code: LimitErrorCode, retryAfterMs: number | null = null, options?: ErrorOptions) {
    super(code, options);
    this.name = "LimitsFetchError";
    this.retryAfterMs = retryAfterMs;
  }
}

function limitWindows(scope: string, rateLimit: unknown, now: number): LimitWindow[] {
  const limit = asRecord(rateLimit);
  if (!limit) return [];
  const reached = limit.limit_reached === true || limit.allowed === false;
  const out: LimitWindow[] = [];
  for (const raw of [limit.primary_window, limit.secondary_window]) {
    const window = asRecord(raw);
    if (!window) continue;
    const resetAt = asNumber(window.reset_at, 0);
    const resetAfter = asNumber(window.reset_after_seconds, -1);
    const resetsAt = resetAt > 0 ? resetAt * 1000 : resetAfter >= 0 ? now + resetAfter * 1000 : 0;
    const usedPercent = Math.min(100, Math.max(0, asNumber(window.used_percent, 0)));
    out.push({
      scope,
      usedPercent,
      windowSeconds: Math.max(0, asNumber(window.limit_window_seconds, 0)),
      resetsAt: resetsAt > 0 ? new Date(resetsAt).toISOString() : null,
      limitReached: reached && usedPercent >= 100,
    });
  }
  return out;
}

export function codexLimits(payload: JsonMap, now = Date.now()): SubscriptionLimits {
  const windows = limitWindows("", payload.rate_limit, now);
  for (const raw of Array.isArray(payload.additional_rate_limits) ? payload.additional_rate_limits : []) {
    const extra = asRecord(raw);
    if (!extra) continue;
    windows.push(...limitWindows(asString(extra.limit_name) || asString(extra.metered_feature), extra.rate_limit, now));
  }
  const credits = asRecord(payload.credits);
  const resets = asRecord(payload.rate_limit_reset_credits);
  const available = Math.max(0, Math.floor(asNumber(resets?.available_count, 0)));
  return {
    plan: asString(payload.plan_type),
    windows,
    credits:
      credits && (credits.unlimited === true || credits.has_credits === true)
        ? { unlimited: credits.unlimited === true, balance: asString(credits.balance) }
        : null,
    resetCredits: resets
      ? { available, applicable: Math.max(0, Math.floor(asNumber(resets.applicable_available_count, available))) }
      : null,
    extraUsage: null,
    fetchedAt: new Date(now).toISOString(),
  };
}

export function claudeLimits(payload: JsonMap, plan: string, now = Date.now()): SubscriptionLimits {
  return {
    plan,
    windows: claudeWindows(payload),
    credits: null,
    resetCredits: null,
    extraUsage: claudeExtraUsage(payload.extra_usage),
    fetchedAt: new Date(now).toISOString(),
  };
}

async function usageAuth(provider: LimitAccount) {
  return providerAuth(provider).catch((error: unknown) => {
    throw error instanceof GateError ? new LimitsFetchError("SIGN_IN_EXPIRED", null, { cause: error }) : error;
  });
}

type UsageReply = { status: number; json: JsonMap | null; retryAfterMs: number | null };

async function getJson(url: string, key: string, headers: Record<string, string>): Promise<UsageReply> {
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json", ...headers, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(LIMITS_TIMEOUT_MS),
      redirect: "error",
    });
    return {
      status: res.status,
      json: res.ok ? asRecord(await readJsonOr(res, null)) : null,
      retryAfterMs: retryAfterMs(res.headers.get("retry-after"), Date.now()),
    };
  } catch {
    return { status: 0, json: null, retryAfterMs: null };
  }
}

function failOn(replies: UsageReply[]): void {
  const limited = replies.find((reply) => reply.status === TOO_MANY_REQUESTS);
  if (limited) throw new LimitsFetchError("UPSTREAM_RATE_LIMITED", limited.retryAfterMs);
  if (replies.some((reply) => reply.status === 401 || reply.status === 403)) throw new LimitsFetchError("UPSTREAM_AUTH");
}

async function fetchUsage(
  provider: LimitAccount,
  url: string,
  extraHeaders: Record<string, string> = {},
): Promise<JsonMap> {
  const auth = await usageAuth(provider);
  const reply = await getJson(url, auth.key, { ...auth.headers, ...extraHeaders });
  failOn([reply]);
  if (!reply.json) throw new LimitsFetchError("UPSTREAM_FAILED");
  return reply.json;
}

async function fetchXaiLimits(provider: LimitAccount): Promise<SubscriptionLimits> {
  const auth = await usageAuth(provider);
  const headers = { ...auth.headers, ...xaiLimitHeaders() };
  const [weekly, monthly, settings] = await Promise.all([
    getJson(XAI_BILLING_WEEKLY_URL, auth.key, headers),
    getJson(XAI_BILLING_MONTHLY_URL, auth.key, headers),
    getJson(XAI_SETTINGS_URL, auth.key, headers),
  ]);
  const billing = [weekly, monthly];
  failOn(billing);
  if (billing.every((result) => result.status === 0 || result.status >= 500)) throw new LimitsFetchError("UPSTREAM_FAILED");
  return xaiLimits(weekly.json, monthly.json, xaiPlan(settings.json) || (await storedPlan(provider.id)));
}

async function storedPlan(providerId: string): Promise<string> {
  const row = await db.orm.public.ProviderLogin.where({ providerId }).select("plan").first();
  return row?.plan ?? "";
}

function planCheckDue(providerId: string, live: boolean, now: number): boolean {
  if (!live && now - (planCheckedAt.get(providerId) ?? -Infinity) < PLAN_CHECK_MS) return false;
  planCheckedAt.set(providerId, now);
  return true;
}

async function currentPlan(
  providerId: string,
  read: () => Promise<string>,
  live: boolean,
  now = Date.now(),
): Promise<string> {
  const [stored, fresh] = await Promise.all([storedPlan(providerId), planCheckDue(providerId, live, now) ? read() : ""]);
  if (fresh && stored && fresh !== stored) summaryRefusedUntil.delete(providerId);
  return fresh || stored;
}

async function saveLoginPlan(providerId: string, plan: string): Promise<void> {
  if (!plan) return;
  try {
    await db.orm.public.ProviderLogin.where({ providerId })
      .where((login) => login.plan.neq(plan))
      .updateAndCount({ plan });
  } catch (err) {
    logger.warn("subscription.plan_save_failed", { providerId, ...errorFields(err) });
  }
}

async function fetchAntigravityLimits(provider: LimitAccount, live: boolean): Promise<SubscriptionLimits> {
  const auth = await usageAuth(provider);
  const { status, json, retryAfter } = await fetchAvailableModels(auth);
  failOn([{ status, json: null, retryAfterMs: retryAfterMs(retryAfter, Date.now()) }]);
  if (status < 200 || status >= 300) throw new LimitsFetchError("UPSTREAM_FAILED");
  const limits = antigravityLimits(json, await currentPlan(provider.id, () => antigravityPlanOf(auth.key), live));
  if (live) summaryRefusedUntil.delete(provider.id);
  const buckets = await accountBuckets(provider.id, auth);
  return buckets.length ? { ...limits, windows: [...limits.windows, ...buckets] } : limits;
}

async function accountBuckets(providerId: string, auth: UpstreamAuth, now = Date.now()): Promise<LimitWindow[]> {
  if ((summaryRefusedUntil.get(providerId) ?? 0) > now) return [];
  const { status, json } = await fetchQuotaSummary(auth);
  if (SUMMARY_REFUSED_STATUSES.has(status)) summaryRefusedUntil.set(providerId, now + SUMMARY_REFUSAL_MS);
  else summaryRefusedUntil.delete(providerId);
  return antigravityQuotaBuckets(json);
}

async function fetchMuseLimits(provider: LimitAccount): Promise<SubscriptionLimits> {
  await usageAuth(provider);
  return {
    plan: await storedPlan(provider.id),
    windows: [],
    credits: null,
    resetCredits: null,
    extraUsage: null,
    fetchedAt: new Date().toISOString(),
  };
}

async function fetchDevinLimits(provider: LimitAccount): Promise<SubscriptionLimits> {
  const auth = await usageAuth(provider);
  const reply = await devinStatusReply(auth.key);
  failOn([{ status: reply.status, json: null, retryAfterMs: retryAfterMs(reply.retryAfter, Date.now()) }]);
  const status = readDevinStatus(reply);
  if (!status) throw new LimitsFetchError("UPSTREAM_FAILED");
  return devinLimits(status);
}

async function probeStatus(kind: SignInKind, auth: UpstreamAuth): Promise<number> {
  if (kind === "antigravity") return (await fetchAvailableModels(auth)).status;
  if (kind === "kimi" || kind === "kimi_ai") return (await getJson(kimiUsageUrl(kind), auth.key, auth.headers)).status;
  if (kind === "muse_code") return (await getJson(museModelsUrl(), auth.key, auth.headers)).status;
  if (kind === "devin") return (await devinStatusReply(auth.key)).status;
  if (kind === "claude") {
    return (await getJson(CLAUDE_USAGE_URL, auth.key, { ...auth.headers, "anthropic-beta": CLAUDE_OAUTH_BETAS.join(",") }))
      .status;
  }
  if (kind === "grok_build") {
    return (await getJson(XAI_BILLING_WEEKLY_URL, auth.key, { ...auth.headers, ...xaiLimitHeaders() })).status;
  }
  return (await getJson(CODEX_USAGE_URL, auth.key, auth.headers)).status;
}

export async function checkSignInSession(kind: SignInKind, session: SignInSession): Promise<SignInCheck> {
  const status = await probeStatus(kind, sessionAuth(kind, session));
  if (status === 401 || status === 403) return "rejected";
  if ((status >= 200 && status < 300) || status === 429) return "valid";
  return "unreachable";
}

async function fetchClaudeLimits(provider: LimitAccount, live: boolean): Promise<SubscriptionLimits> {
  const json = await fetchUsage(provider, CLAUDE_USAGE_URL, { "anthropic-beta": CLAUDE_OAUTH_BETAS.join(",") });
  const plan = await currentPlan(provider.id, async () => claudeProfilePlan((await usageAuth(provider)).key), live);
  return claudeLimits(json, plan);
}

export async function fetchSubscriptionLimits(
  provider: LimitAccount,
  options: { live?: boolean } = {},
): Promise<SubscriptionLimits | null> {
  const limits = await readSubscriptionLimits(provider, options.live === true);
  if (limits) await saveLoginPlan(provider.id, limits.plan);
  return limits;
}

async function readSubscriptionLimits(provider: LimitAccount, live: boolean): Promise<SubscriptionLimits | null> {
  if (!reportsLimits(provider.kind)) return null;
  if (provider.kind === "antigravity") return fetchAntigravityLimits(provider, live);
  if (provider.kind === "claude") return fetchClaudeLimits(provider, live);
  if (provider.kind === "grok_build") return fetchXaiLimits(provider);
  if (provider.kind === "kimi" || provider.kind === "kimi_ai") {
    return kimiLimits(await fetchUsage(provider, kimiUsageUrl(provider.kind)), await storedPlan(provider.id));
  }
  if (provider.kind === "muse_code") return fetchMuseLimits(provider);
  if (provider.kind === "devin") return fetchDevinLimits(provider);
  return codexLimits(await fetchUsage(provider, CODEX_USAGE_URL));
}

export function limitFailure(error: unknown): LimitFetchFailure {
  if (error instanceof LimitsFetchError) {
    return { code: error.message as LimitErrorCode, retryAfterMs: error.retryAfterMs };
  }
  return { code: "UPSTREAM_FAILED", retryAfterMs: null };
}

export function limitsSnapshot(providerId: string): SubscriptionLimits | null {
  return cache.get(providerId) ?? null;
}

export function rememberLimits(providerId: string, limits: SubscriptionLimits): void {
  const current = cache.get(providerId);
  cache.set(providerId, current ? newestLimits(current, limits) : limits);
}

export function dropCachedLimits(providerId: string): void {
  cache.delete(providerId);
}

export function forgetAccountChecks(providerId: string): void {
  cache.delete(providerId);
  summaryRefusedUntil.delete(providerId);
  planCheckedAt.delete(providerId);
}

export async function forgetLimits(providerId: string, now = Date.now()): Promise<void> {
  forgetAccountChecks(providerId);
  try {
    const written = await atomic.increment(
      db,
      "ProviderLimitSnapshot",
      { providerId },
      { version: 1 },
      { fetchedAt: null, error: "", failures: 0, nextAt: new Date(now) },
    );
    if (written) notifyLive("limits");

  } catch (err) {
    logger.warn("subscription.limits_forget_failed", { providerId, ...errorFields(err) });
  }
}
