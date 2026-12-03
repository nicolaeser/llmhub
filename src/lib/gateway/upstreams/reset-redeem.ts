import "server-only";
import { randomUUID } from "node:crypto";
import db from "@/lib/db/prisma";
import { prefixPattern } from "@/lib/db/like";
import { writeAudit } from "@/lib/audit";
import { GateError } from "@/lib/gateway/errors";
import { autoResetPolicies } from "@/lib/gateway/routing/account-routing";
import { isResetKind } from "@/lib/gateway/routing/auto-reset-policy";
import { clearCooldowns } from "@/lib/gateway/routing/provider-health";
import { hasExhaustedQuota } from "@/lib/gateway/routing/quota";
import { isModelLimitWindow } from "@/lib/gateway/upstreams/claude-usage";
import { providerAuth } from "@/lib/gateway/upstreams/credentials";
import {
  claimClaudeReset,
  claudeResetCredits,
  codexCreditViews,
  codexResetCredits,
  consumeCodexCredit,
  fetchClaudeOrg,
  fetchClaudeResets,
  fetchCodexCredits,
  redeemSucceeded,
} from "@/lib/gateway/upstreams/reset-credits";
import { claudeResetOptions, codexResetOptions, pickResetOption } from "@/lib/gateway/upstreams/reset-options";
import {
  blockUsageReads,
  expireResetView,
  freshLimits,
  HEADER_POLL_MS,
  readStoredSnapshot,
  storeResetView,
  touchLimitSnapshot,
  usageBlockedUntil,
} from "@/lib/gateway/upstreams/limit-store";
import { limitsUpdatedAt } from "@/lib/gateway/upstreams/observed-limits";
import {
  parseResetState,
  RESET_STATE_PREFIX,
  resetCreditsView,
  resetStateKey,
  RETRY_WINDOW_MS,
} from "@/lib/gateway/upstreams/reset-state";
import { limitsSnapshot } from "@/lib/gateway/upstreams/subscription-limits";
import { acquireLease, releaseLease } from "@/lib/jobs/lease";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { RESET_KINDS } from "@/schemas/resets";
import type { LimitWindow, SubscriptionLimits, UpstreamAuth } from "@/types/providers";
import type {
  AutoResetOutcome,
  AutoResetPolicy,
  AutoSkipReason,
  AutoUsage,
  ClaudeResetBlock,
  CodexCreditList,
  PendingClaim,
  RedeemOutcome,
  ResetCreditView,
  ResetKind,
  ResetOption,
  ResetOptionRules,
  ResetProvider,
  ResetResult,
  ResetState,
  ResetTrigger,
  StatusRead,
  StoredResetView,
} from "@/types/resets";

export const AUTO_GUARD_MS = 15 * 60_000;
const LEASE_MS = 90_000;
const CLAUDE_VIEW_AGE_MS = 60 * 60_000;
const CLAUDE_REFRESH_AGE_MS = 5 * 60_000;
const CLAUDE_DECISION_AGE_MS = 10 * 60_000;
const CLAUDE_REDEEM_AGE_MS = 2 * 60_000;
const CODEX_VIEW_AGE_MS = 15 * 60_000;
const CODEX_REFRESH_AGE_MS = 2 * 60_000;
const ORG_TTL_MS = 60 * 60_000;
const READ_BACKOFF_MS = 5 * 60_000;
const RATE_LIMIT_BACKOFF_MS = 60 * 60_000;
const USAGE_MAX_AGE_MS = 10 * 60_000;
const CLAUDE_USAGE_MAX_AGE_MS = 2 * HEADER_POLL_MS;
const FORCED_LIMITS_MS = 10_000;
const HOOK_LIMITS_MS = 60_000;
const CLAUDE_HOOK_LIMITS_MS = 5 * 60_000;
const SETTLE_DELAY_MS = 20_000;
const HOOK_THROTTLE_MS = 60_000;
const FULL_PERCENT = 100;
const WORKER_ACTOR = "worker";
const LOCK_PREFIX = "provider_reset_lock:";
const AUTO_LOCK_PREFIX = "provider_reset_auto_lock:";
const POOL_GUARD_PREFIX = "provider_reset_pool:";
const UNLISTED_CREDIT: ResetCreditView = { id: "", title: "", expiresAt: null };

type Cached<T> = { at: number; value: T | null };

const claudeStatus = new Map<string, Cached<ClaudeResetBlock>>();
const codexStatus = new Map<string, Cached<CodexCreditList>>();
const readBackoff = new Map<string, number>();
const orgs = new Map<string, { at: number; uuid: string }>();
const hookRuns = new Map<string, Promise<AutoResetOutcome>>();
const hookAt = new Map<string, number>();

function skipped(reason: AutoSkipReason): AutoResetOutcome {
  return { status: "skipped", reason };
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function liveWindow(window: LimitWindow, now: number): LimitWindow {
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  return Number.isFinite(resetsAt) && resetsAt <= now ? { ...window, usedPercent: 0, limitReached: false } : window;
}

function resettableWindows(limits: SubscriptionLimits, now: number): LimitWindow[] {
  return limits.windows
    .filter((window) => !window.scope || isModelLimitWindow(window))
    .map((window) => liveWindow(window, now));
}

export function accountUsage(limits: SubscriptionLimits | null, now: number): number | null {
  if (!limits) return null;
  const windows = resettableWindows(limits, now);
  if (!windows.length) return null;
  if (windows.some((window) => window.limitReached)) return FULL_PERCENT;
  return Math.max(...windows.map((window) => window.usedPercent));
}

export function accountRecovery(limits: SubscriptionLimits | null, percent: number, now: number): number {
  if (!limits) return Infinity;
  const tight = resettableWindows(limits, now).filter((window) => window.limitReached || window.usedPercent >= percent);
  if (!tight.length) return 0;
  return Math.max(...tight.map((window) => (window.resetsAt ? Date.parse(window.resetsAt) : Infinity)));
}

export function dueForReset(policy: AutoResetPolicy, usages: AutoUsage[], focusId: string | null): string[] {
  const over = (item: AutoUsage) => item.usage !== null && item.usage >= policy.percent;
  const longestWait = (a: AutoUsage, b: AutoUsage) => (b.recovery === a.recovery ? 0 : b.recovery > a.recovery ? 1 : -1);
  if (policy.scope === "account") {
    return usages
      .filter((item) => (focusId === null || item.id === focusId) && over(item))
      .sort(longestWait)
      .map((item) => item.id);
  }
  if (!usages.length || !usages.every(over)) return [];
  return [...usages].sort(longestWait).map((item) => item.id);
}

export function autoGuardOpen(state: ResetState, now: number): boolean {
  return state.pending === null && now - state.lastAutoAt >= AUTO_GUARD_MS;
}

function lockKey(providerId: string): string {
  return `${LOCK_PREFIX}${providerId}`;
}

export async function loadResetState(providerId: string): Promise<ResetState> {
  const row = await db.orm.public.Setting.where({ key: resetStateKey(providerId) }).first();
  return parseResetState(row?.value, providerId);
}

async function touchQuietly(providerId: string): Promise<void> {
  await touchLimitSnapshot(providerId).catch((err: unknown) => {
    logger.warn("provider.reset_touch_failed", { providerId, ...errorFields(err) });
  });
}

async function saveResetState(providerId: string, state: ResetState): Promise<void> {
  const key = resetStateKey(providerId);
  if (!state.pending && !state.lastAutoAt) {
    await db.orm.public.Setting.where({ key }).deleteAndCount();
  } else {
    const value = JSON.stringify(state);
    await db.orm.public.Setting.upsert({ create: { key, value }, update: { value }, conflictOn: { key } });
  }
  await touchQuietly(providerId);
}

async function expireViewQuietly(providerId: string): Promise<void> {
  await expireResetView(providerId).catch((err: unknown) => {
    logger.warn("provider.reset_view_expire_failed", { providerId, ...errorFields(err) });
  });
}

async function withLease<T>(key: string, work: () => Promise<T>): Promise<{ value: T } | null> {
  const token = await acquireLease(key, LEASE_MS);
  if (!token) return null;
  try {
    return { value: await work() };
  } finally {
    await releaseLease(key, token).catch((err: unknown) => {
      logger.warn("provider.reset_lease_release_failed", { key, ...errorFields(err) });
    });
  }
}

async function authFor(provider: ResetProvider): Promise<UpstreamAuth> {
  try {
    return await providerAuth(provider);
  } catch (error) {
    if (error instanceof GateError) throw new Error("SIGN_IN_EXPIRED", { cause: error });
    throw error;
  }
}

export function sharesUsageBlock(kind: string): boolean {
  return kind === "claude";
}

async function sharedBlockUntil(provider: ResetProvider, now: number): Promise<number | null> {
  if (!sharesUsageBlock(provider.kind)) return null;
  return usageBlockedUntil(provider.id, now).catch((err: unknown) => {
    logger.warn("provider.reset_block_read_failed", { providerId: provider.id, ...errorFields(err) });
    return null;
  });
}

async function rateLimitedUntil(provider: ResetProvider, retryAfterMs: number | null, now: number): Promise<number> {
  const fallback = now + (retryAfterMs ?? RATE_LIMIT_BACKOFF_MS);
  if (!sharesUsageBlock(provider.kind)) return fallback;
  const blocked = await blockUsageReads(provider.id, retryAfterMs, now).catch((err: unknown) => {
    logger.warn("provider.reset_block_write_failed", { providerId: provider.id, ...errorFields(err) });
    return null;
  });
  return blocked ?? fallback;
}

async function cachedRead<T>(
  cache: Map<string, Cached<T>>,
  provider: ResetProvider,
  maxAgeMs: number,
  now: number,
  read: (auth: UpstreamAuth) => Promise<StatusRead<T>>,
): Promise<Cached<T> | null> {
  const hit = cache.get(provider.id) ?? null;
  if (hit && now - hit.at <= maxAgeMs) return hit;
  if ((readBackoff.get(provider.id) ?? 0) > now) return hit;
  const blocked = await sharedBlockUntil(provider, now);
  if (blocked !== null) {
    readBackoff.set(provider.id, blocked);
    return hit;
  }
  let auth: UpstreamAuth;
  try {
    auth = await providerAuth(provider);
  } catch (err) {
    readBackoff.set(provider.id, now + READ_BACKOFF_MS);
    logger.warn("provider.reset_status_failed", { providerId: provider.id, kind: provider.kind, ...errorFields(err) });
    return hit;
  }
  const res = await read(auth);
  if (res.status >= 200 && res.status < 300) {
    const entry = { at: now, value: res.value };
    cache.set(provider.id, entry);
    readBackoff.delete(provider.id);
    if (!res.value) logger.warn("provider.reset_status_invalid", { providerId: provider.id, kind: provider.kind });
    return entry;
  }
  readBackoff.set(
    provider.id,
    res.status === 429 ? await rateLimitedUntil(provider, res.retryAfterMs, now) : now + READ_BACKOFF_MS,
  );
  logger.warn("provider.reset_status_failed", { providerId: provider.id, kind: provider.kind, status: res.status });
  return hit;
}

function readClaude(provider: ResetProvider, maxAgeMs: number, now: number) {
  return cachedRead(claudeStatus, provider, maxAgeMs, now, fetchClaudeResets);
}

function readCodex(provider: ResetProvider, maxAgeMs: number, now: number) {
  return cachedRead(codexStatus, provider, maxAgeMs, now, fetchCodexCredits);
}

function forgetResetStatus(providerId: string): void {
  claudeStatus.delete(providerId);
  codexStatus.delete(providerId);
}

async function orgOf(provider: ResetProvider, auth: UpstreamAuth, now: number): Promise<string> {
  const cached = orgs.get(provider.id);
  if (cached && now - cached.at < ORG_TTL_MS) return cached.uuid;
  const uuid = await fetchClaudeOrg(auth);
  if (uuid) orgs.set(provider.id, { at: now, uuid });
  return uuid;
}

async function auditRedeem(
  provider: ResetProvider,
  claim: PendingClaim,
  actor: string,
  trigger: ResetTrigger,
  result: ResetResult | "expired",
  windowsReset: number,
): Promise<void> {
  await writeAudit({
    actor,
    action: "provider.reset_redeem",
    objectType: "provider",
    objectId: provider.id,
    after: {
      kind: claim.kind,
      trigger,
      result,
      attempt: claim.attempts,
      requestId: claim.requestId,
      ...(claim.creditId ? { creditId: claim.creditId } : {}),
      ...(claim.grantId ? { grantId: claim.grantId } : {}),
      windowsReset,
    },
  }).catch((err: unknown) => {
    logger.error("provider.reset_audit_failed", { providerId: provider.id, result, ...errorFields(err) });
  });
}

async function freshStatusAt(provider: ResetProvider, now: number): Promise<number> {
  if (provider.kind === "codex") {
    const limits = await freshLimits(provider, FORCED_LIMITS_MS).catch(() => null);
    return limits ? Date.parse(limits.fetchedAt) : 0;
  }
  return (await readClaude(provider, 0, now))?.at ?? 0;
}

async function settleStaleLocked(provider: ResetProvider, actor: string, now: number): Promise<boolean> {
  const state = await loadResetState(provider.id);
  const pending = state.pending;
  if (!pending) return true;
  const retryUntil = pending.startedAt + RETRY_WINDOW_MS;
  if (now <= retryUntil) return false;
  if ((await freshStatusAt(provider, now)) <= retryUntil) return false;
  await saveResetState(provider.id, { ...state, pending: null });
  await auditRedeem(provider, pending, actor, pending.trigger, "expired", 0);
  return true;
}

function codexOptions(
  limits: SubscriptionLimits | null,
  list: CodexCreditList | null,
  now: number,
  rules: ResetOptionRules,
): ResetOption[] {
  const listed = codexCreditViews(list, now);
  const credits = listed.length ? listed : [UNLISTED_CREDIT];
  return codexResetOptions(limits?.resetCredits?.applicable ?? 0, credits, limits?.windows ?? [], now, rules).options;
}

function claudeOptions(
  provider: ResetProvider,
  block: ClaudeResetBlock,
  now: number,
  rules: ResetOptionRules,
): ResetOption[] {
  const windows = block.windows.length ? block.windows : (limitsSnapshot(provider.id)?.windows ?? []);
  return claudeResetOptions(block, windows, now, rules).options;
}

async function newClaim(
  provider: ResetProvider & { kind: ResetKind },
  auth: UpstreamAuth,
  actor: string,
  trigger: ResetTrigger,
  statusAgeMs: number,
  now: number,
  choice: string,
  rules: ResetOptionRules,
): Promise<PendingClaim> {
  const base = { requestId: randomUUID(), startedAt: now, attempts: 0, trigger, actor };
  if (provider.kind === "codex") {
    const limits = await freshLimits(provider, FORCED_LIMITS_MS);
    if (!limits) throw new Error("RESET_NOT_AVAILABLE");
    const list = (await readCodex(provider, CODEX_REFRESH_AGE_MS, now))?.value ?? null;
    const credit = pickResetOption(codexOptions(limits, list, now, rules), choice, trigger);
    return { kind: "codex", ...base, ...(credit.id ? { creditId: credit.id } : {}) };
  }
  const block = (await readClaude(provider, statusAgeMs, now))?.value ?? null;
  if (block?.cooldownUntil && Date.parse(block.cooldownUntil) > now) throw new Error("RESET_COOLDOWN");
  if (!block) throw new Error("RESET_NOT_AVAILABLE");
  const grant = pickResetOption(claudeOptions(provider, block, now, rules), choice, trigger);
  const orgUuid = await orgOf(provider, auth, now);
  if (!orgUuid) throw new Error("UPSTREAM_FAILED");
  return { kind: "claude", ...base, grantId: grant.id, orgUuid };
}

function sendClaim(auth: UpstreamAuth, claim: PendingClaim): Promise<RedeemOutcome> {
  if (claim.kind === "codex") {
    return consumeCodexCredit(auth, { redeemRequestId: claim.requestId, creditId: claim.creditId });
  }
  return claimClaudeReset(auth, {
    orgUuid: claim.orgUuid ?? "",
    grantId: claim.grantId ?? "",
    requestId: claim.requestId,
  });
}

function scheduleRecheck(provider: ResetProvider, deployments: string[]): void {
  const timer = setTimeout(() => {
    void freshLimits(provider, SETTLE_DELAY_MS / 2)
      .then(() => clearCooldowns(deployments))
      .catch((err: unknown) => {
        logger.warn("provider.reset_refresh_failed", { providerId: provider.id, ...errorFields(err) });
      });
  }, SETTLE_DELAY_MS);
  timer.unref?.();
}

async function afterReset(provider: ResetProvider): Promise<void> {
  forgetResetStatus(provider.id);
  await expireViewQuietly(provider.id);
  const deployments = (
    await db.orm.public.Deployment.where({ providerId: provider.id }).select("id").all()
  ).map((row) => row.id);
  await clearCooldowns(deployments);
  const limits = await freshLimits(provider, 0).catch((err: unknown) => {
    logger.warn("provider.reset_refresh_failed", { providerId: provider.id, ...errorFields(err) });
    return null;
  });
  if (!limits || hasExhaustedQuota(limits, Date.now())) scheduleRecheck(provider, deployments);
}

async function redeemLocked(
  provider: ResetProvider & { kind: ResetKind },
  actor: string,
  trigger: ResetTrigger,
  statusAgeMs: number,
  now: number,
  choice: string,
  rules: ResetOptionRules,
): Promise<RedeemOutcome> {
  let state = await loadResetState(provider.id);
  if (state.pending && trigger === "auto") throw new Error("RESET_PENDING");
  if (state.pending && now > state.pending.startedAt + RETRY_WINDOW_MS) {
    if (!(await settleStaleLocked(provider, actor, now))) throw new Error("RESET_PENDING");
    state = await loadResetState(provider.id);
  }
  if (state.pending && choice && choice !== (state.pending.creditId ?? state.pending.grantId)) throw new Error("RESET_PENDING");
  const auth = await authFor(provider);
  const pending = state.pending ?? (await newClaim(provider, auth, actor, trigger, statusAgeMs, now, choice, rules));
  const claim: PendingClaim = { ...pending, attempts: pending.attempts + 1 };
  const lastAutoAt = trigger === "auto" ? now : state.lastAutoAt;
  await saveResetState(provider.id, { pending: claim, lastAutoAt });
  const outcome = await sendClaim(auth, claim);
  if (outcome.result !== "unknown") await saveResetState(provider.id, { pending: null, lastAutoAt });
  await auditRedeem(provider, claim, actor, trigger, outcome.result, outcome.windowsReset);
  if (outcome.result === "unknown") {
    logger.warn("provider.reset_outcome_unknown", { providerId: provider.id, kind: provider.kind, attempt: claim.attempts });
  } else if (redeemSucceeded(outcome.result)) {
    await afterReset(provider);
  } else {
    forgetResetStatus(provider.id);
    await expireViewQuietly(provider.id);
  }
  return outcome;
}

export async function redeemReset(
  provider: ResetProvider,
  options: {
    actor: string;
    trigger: ResetTrigger;
    now?: number;
    statusAgeMs?: number;
    choice?: string;
    reachedPercent?: number;
  },
): Promise<RedeemOutcome> {
  const kind = provider.kind;
  if (!isResetKind(kind)) throw new Error("RESET_UNSUPPORTED");
  const now = options.now ?? Date.now();
  const leased = await withLease(lockKey(provider.id), () =>
    redeemLocked(
      { ...provider, kind },
      options.actor,
      options.trigger,
      options.statusAgeMs ?? CLAUDE_REDEEM_AGE_MS,
      now,
      options.choice ?? "",
      options.reachedPercent === undefined ? {} : { reachedPercent: options.reachedPercent },
    ),
  );
  if (!leased) throw new Error("RESET_BUSY");
  return leased.value;
}

async function settleForView(provider: ResetProvider, locked: boolean, now: number): Promise<boolean> {
  if (locked) return settleStaleLocked(provider, WORKER_ACTOR, now);
  const settled = await withLease(lockKey(provider.id), () => settleStaleLocked(provider, WORKER_ACTOR, now));
  return settled?.value ?? false;
}

async function resetView(
  provider: ResetProvider & { kind: ResetKind },
  limits: SubscriptionLimits,
  refresh: boolean,
  locked: boolean,
  now: number,
): Promise<StoredResetView | null> {
  let state = await loadResetState(provider.id);
  if (state.pending && now > state.pending.startedAt + RETRY_WINDOW_MS) {
    if (await settleForView(provider, locked, now)) state = await loadResetState(provider.id);
  }
  let stored: StoredResetView | null;
  if (provider.kind === "codex") {
    const list = await readCodex(provider, refresh ? CODEX_REFRESH_AGE_MS : CODEX_VIEW_AGE_MS, now);
    const credits = codexResetCredits(limits.resetCredits, list?.value ?? null, now, limits.windows);
    stored = credits ? { ...credits, checkedAt: limits.fetchedAt } : null;
  } else {
    const status = await readClaude(provider, refresh ? CLAUDE_REFRESH_AGE_MS : CLAUDE_VIEW_AGE_MS, now);
    stored = status?.value
      ? { ...claudeResetCredits(status.value, now), checkedAt: iso(status.at), claude: status.value }
      : null;
  }
  const view = resetCreditsView(provider.kind, limits, stored, state, now);
  if (!view) return null;
  return stored?.claude ? { ...view, claude: stored.claude } : view;
}

export async function withResetDetails(
  provider: ResetProvider,
  limits: SubscriptionLimits | null,
  options: { refresh?: boolean; now?: number; locked?: boolean } = {},
): Promise<SubscriptionLimits | null> {
  const kind = provider.kind;
  if (!limits || !isResetKind(kind)) return limits;
  try {
    const credits = await resetView(
      { ...provider, kind },
      limits,
      options.refresh === true,
      options.locked === true,
      options.now ?? Date.now(),
    );
    return credits ? { ...limits, resetCredits: credits } : limits;
  } catch (err) {
    logger.warn("provider.reset_view_failed", { providerId: provider.id, kind, ...errorFields(err) });
    return limits;
  }
}

function viewAgeMs(kind: ResetKind, refresh: boolean): number {
  if (kind === "codex") return refresh ? CODEX_REFRESH_AGE_MS : CODEX_VIEW_AGE_MS;
  return refresh ? CLAUDE_REFRESH_AGE_MS : CLAUDE_VIEW_AGE_MS;
}

export function resetViewDue(kind: string, resetsAt: number | null, refresh: boolean, now: number): boolean {
  return isResetKind(kind) && (resetsAt === null || now - resetsAt >= viewAgeMs(kind, refresh));
}

export async function refreshResetView(
  provider: ResetProvider,
  options: { refresh: boolean; now?: number },
): Promise<boolean> {
  const kind = provider.kind;
  if (!isResetKind(kind)) return false;
  const now = options.now ?? Date.now();
  const leased = await withLease(lockKey(provider.id), async () => {
    const stored = await readStoredSnapshot(provider.id);
    if (!stored?.limits || !resetViewDue(kind, stored.resetsAt, options.refresh, now)) return false;
    const detailed = await withResetDetails(provider, stored.limits, { refresh: options.refresh, now, locked: true });
    const view = detailed?.resetCredits ?? null;
    const read = kind === "codex" || Boolean(view?.checkedAt);
    const retryIn = Math.max(READ_BACKOFF_MS, (readBackoff.get(provider.id) ?? 0) - now);
    await storeResetView(provider.id, read ? view : stored.resets, read ? now : now - viewAgeMs(kind, false) + retryIn);
    return true;
  });
  return leased?.value ?? false;
}

async function usageLimits(provider: ResetProvider, now: number): Promise<SubscriptionLimits | null> {
  const maxAgeMs = provider.kind === "claude" ? CLAUDE_USAGE_MAX_AGE_MS : USAGE_MAX_AGE_MS;
  const cached = limitsSnapshot(provider.id);
  if (cached && now - limitsUpdatedAt(cached) < maxAgeMs) return cached;
  return freshLimits(provider, maxAgeMs).catch((err: unknown) => {
    logger.warn("provider.reset_usage_failed", { providerId: provider.id, ...errorFields(err) });
    return cached;
  });
}

async function applicableNow(
  provider: ResetProvider & { kind: ResetKind },
  now: number,
  rules: ResetOptionRules,
): Promise<boolean> {
  let options: ResetOption[];
  if (provider.kind === "codex") {
    const limits = await usageLimits(provider, now);
    if (!((limits?.resetCredits?.applicable ?? 0) > 0)) return false;
    options = codexOptions(limits, (await readCodex(provider, CODEX_VIEW_AGE_MS, now))?.value ?? null, now, rules);
  } else {
    const block = (await readClaude(provider, CLAUDE_DECISION_AGE_MS, now))?.value ?? null;
    if (!block) return false;
    options = claudeOptions(provider, block, now, rules);
  }
  return options.some((option) => option.recommended && option.helpsNow && option.blocker === null);
}

async function poolGuardAt(kind: ResetKind): Promise<number> {
  const row = await db.orm.public.Setting.where({ key: `${POOL_GUARD_PREFIX}${kind}` }).first();
  const at = Number(row?.value);
  return Number.isFinite(at) ? at : 0;
}

async function savePoolGuard(kind: ResetKind, now: number): Promise<void> {
  const key = `${POOL_GUARD_PREFIX}${kind}`;
  const value = String(now);
  await db.orm.public.Setting.upsert({ create: { key, value }, update: { value }, conflictOn: { key } });
}

async function redeemDue(
  kind: ResetKind,
  policy: AutoResetPolicy,
  accounts: ResetProvider[],
  due: string[],
  now: number,
): Promise<AutoResetOutcome[]> {
  if (policy.scope === "pool" && now - (await poolGuardAt(kind)) < AUTO_GUARD_MS) return [skipped("guard")];
  const outcomes: AutoResetOutcome[] = [];
  let reason: AutoSkipReason = "not_applicable";
  for (const id of due) {
    const account = accounts.find((item) => item.id === id);
    if (!account) continue;
    const provider = { ...account, kind };
    const state = await loadResetState(id);
    if (!autoGuardOpen(state, now)) {
      reason = state.pending ? "pending" : "guard";
      continue;
    }
    if (!(await applicableNow(provider, now, { reachedPercent: policy.percent }))) continue;
    if (policy.scope === "pool") await savePoolGuard(kind, now);
    try {
      const outcome = await redeemReset(provider, {
        actor: WORKER_ACTOR,
        trigger: "auto",
        now,
        statusAgeMs: CLAUDE_DECISION_AGE_MS,
        reachedPercent: policy.percent,
      });
      outcomes.push({
        status: redeemSucceeded(outcome.result) ? "redeemed" : "attempted",
        providerId: id,
        result: outcome.result,
      });
    } catch (err) {
      logger.warn("provider.reset_auto_failed", { providerId: id, kind, ...errorFields(err) });
      reason = "error";
    }
    if (policy.scope === "pool") break;
  }
  return outcomes.length ? outcomes : [skipped(reason)];
}

async function evaluateKind(
  kind: ResetKind,
  policy: AutoResetPolicy,
  focusId: string | null,
  now: number,
): Promise<AutoResetOutcome[]> {
  const accounts = await db.orm.public.ProviderConnection.where({ kind, enabled: true })
    .where((provider) => provider.login.some({ status: "active" }))
    .select("id", "kind", "apiKey")
    .all();
  if (!accounts.length || (focusId !== null && !accounts.some((account) => account.id === focusId))) {
    return [skipped("no_accounts")];
  }
  const usages = await Promise.all(
    accounts.map(async (account): Promise<AutoUsage> => {
      const limits = await usageLimits(account, now);
      return { id: account.id, usage: accountUsage(limits, now), recovery: accountRecovery(limits, policy.percent, now) };
    }),
  );
  const due = dueForReset(policy, usages, focusId);
  if (!due.length) return [skipped(policy.scope === "pool" ? "pool_has_room" : "below_threshold")];
  const leased = await withLease(`${AUTO_LOCK_PREFIX}${kind}`, () => redeemDue(kind, policy, accounts, due, now));
  return leased ? leased.value : [skipped("busy")];
}

async function autoRedeemFor(providerId: string, now: number): Promise<AutoResetOutcome> {
  const provider = await db.orm.public.ProviderConnection.where({ id: providerId }).select("id", "kind", "apiKey").first();
  if (!provider || !isResetKind(provider.kind)) return skipped("unsupported");
  const policy = (await autoResetPolicies(now))[provider.kind];
  if (!policy?.enabled) return skipped("off");
  await freshLimits(provider, provider.kind === "claude" ? CLAUDE_HOOK_LIMITS_MS : HOOK_LIMITS_MS).catch((err: unknown) => {
    logger.warn("provider.reset_usage_failed", { providerId, ...errorFields(err) });
  });
  const outcomes = await evaluateKind(provider.kind, policy, providerId, now);
  return outcomes.find((item) => "providerId" in item && item.providerId === providerId) ?? outcomes[0] ?? skipped("not_applicable");
}

export function autoRedeemIfDue(providerId: string): Promise<AutoResetOutcome> {
  const running = hookRuns.get(providerId);
  if (running) return running;
  const now = Date.now();
  if (now - (hookAt.get(providerId) ?? 0) < HOOK_THROTTLE_MS) return Promise.resolve(skipped("guard"));
  hookAt.set(providerId, now);
  const run = autoRedeemFor(providerId, now)
    .catch((err: unknown) => {
      logger.warn("provider.reset_auto_failed", { providerId, ...errorFields(err) });
      return skipped("error");
    })
    .finally(() => hookRuns.delete(providerId));
  hookRuns.set(providerId, run);
  return run;
}

async function settleStalePending(now: number): Promise<void> {
  const rows = await db.orm.public.Setting.where((setting) => setting.key.like(prefixPattern(RESET_STATE_PREFIX))).all();
  for (const row of rows) {
    const providerId = row.key.slice(RESET_STATE_PREFIX.length);
    const provider = await db.orm.public.ProviderConnection.where({ id: providerId }).select("id", "kind", "apiKey").first();
    if (!provider) {
      await db.orm.public.Setting.where({ key: row.key }).deleteAndCount();
      continue;
    }

    const state = parseResetState(row.value, providerId);
    if (state.pending && now > state.pending.startedAt + RETRY_WINDOW_MS) {
      await withLease(lockKey(providerId), () => settleStaleLocked(provider, WORKER_ACTOR, now));
    }
  }
}

export async function runAutoResets(now = Date.now()): Promise<number> {
  await settleStalePending(now);
  const policies = await autoResetPolicies(now);
  let redeemed = 0;
  for (const kind of RESET_KINDS) {
    const policy = policies[kind];
    if (!policy?.enabled) continue;
    const outcomes = await evaluateKind(kind, policy, null, now);
    redeemed += outcomes.filter((item) => item.status === "redeemed").length;
  }
  return redeemed;
}
