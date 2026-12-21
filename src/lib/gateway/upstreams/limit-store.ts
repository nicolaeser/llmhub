import "server-only";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { ModelAccessor, ModelCallbackTools } from "@prisma/orm-postgres/orm-client";
import type { Contract } from "@/generated/prisma/contract";
import { writeAudit } from "@/lib/audit";
import db from "@/lib/db/prisma";
import { isForeignKeyViolation } from "@/lib/db/errors";
import { atomic } from "@/lib/db/sql";
import type { JsonValue, RowInput } from "@/lib/db/types";

import { asRecord } from "@/lib/gateway/core";
import { isResetKind } from "@/lib/gateway/routing/auto-reset-policy";
import { accountRecoveryAt, hasExhaustedQuota, quotaExhausted } from "@/lib/gateway/routing/quota";
import { CLAUDE_FIVE_HOUR_SECONDS, withKnownSession, withSessionEvidence } from "@/lib/gateway/upstreams/claude-usage";
import {
  hidesIdleSession,
  limitsFromHeaders,
  limitsFromTraffic,
  PROVIDER_CATALOG,
  reportsLimits,
  startsWindows,
} from "@/lib/gateway/upstreams/provider-kinds";
import {
  claudeHeaderWindows,
  claudeModelLimitReached,
  claudeSessionEvidence,
  codexHeaderWindows,
  isObservedWindow,
  limitsUpdatedAt,
  observedWindowsBefore,
  observedWindowsSince,
  observedChanged,
  observedFlipped,
  observedTime,
  planChanged,
  withModelLimitReached,
  withObservedWindows,
} from "@/lib/gateway/upstreams/observed-limits";
import { parseResetState, resetCreditsView, resetStateKey } from "@/lib/gateway/upstreams/reset-state";
import {
  dropCachedLimits,
  fetchSubscriptionLimits,
  forgetAccountChecks,
  LimitsFetchError,
  limitFailure,
  limitsSnapshot,
  rememberLimits,
} from "@/lib/gateway/upstreams/subscription-limits";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { notifyLive } from "@/lib/updates/live-topics";
import type { CooldownDetail } from "@/types/provider-health";
import type {
  KickoffReset,
  LimitAccount,
  LimitFetchFailure,
  LimitPollAccount,
  LimitRefreshMode,
  LimitRefreshResult,
  LimitSnapshot,
  LimitWindow,
  StoredLimitSnapshot,
  SubscriptionLimits,
} from "@/types/providers";
import type { ResetCredits, ResetState } from "@/types/resets";

export const LIMITS_POLL_MS = 3 * 60_000;
export const HEADER_POLL_MS = 30 * 60_000;
export const HEADER_FULL_READ_MS = 2 * 3_600_000;
export const PAUSED_POLL_MS = 30 * 60_000;
export const POLL_JITTER = 0.15;
export const MIN_POLL_GAP_MS = 60_000;
export const RESET_GRACE_MS = 30_000;
export const RESET_GRACE_JITTER_MS = 15_000;
export const MANUAL_REFRESH_GAP_MS = 60_000;
export const CLAUDE_MANUAL_REFRESH_GAP_MS = 5 * 60_000;
export const LIVE_REFRESH_GAP_MS = 10_000;
export const ERROR_BACKOFF_MS = 60_000;
export const AUTH_BACKOFF_MS = 5 * 60_000;
export const MAX_BACKOFF_MS = 30 * 60_000;
export const RATE_LIMIT_WAIT_MS = 15 * 60_000;
export const MAX_RATE_LIMIT_WAIT_MS = 2 * 3_600_000;
export const RATE_LIMIT_JITTER = 0.1;
export const OBSERVED_WRITE_GAP_MS = 30_000;
export const OBSERVED_REFRESH_MS = 5 * 60_000;
const LIMIT_LEASE_MS = 60_000;
const HYDRATE_MS = 15_000;
const LEASE_WAIT_MS = 5_000;
const LEASE_POLL_MS = 250;
const NUDGE_GAP_MS = 60_000;
const OBSERVED_WRITE_ATTEMPTS = 3;
const POLL_WRITE_ATTEMPTS = 3;
const RATE_LIMITED = "UPSTREAM_RATE_LIMITED";

const LIMIT_ACCOUNT_KINDS = PROVIDER_CATALOG.filter((spec) => reportsLimits(spec.kind)).map((spec) => spec.kind);

type ProviderFields = ModelAccessor<Contract, "ProviderConnection", "public">;
type ProviderTools = ModelCallbackTools<Contract, "ProviderConnection", "public">;
type SnapshotFields = ModelAccessor<Contract, "ProviderLimitSnapshot", "public">;
type SnapshotTools = ModelCallbackTools<Contract, "ProviderLimitSnapshot", "public">;

function activeAccount(provider: ProviderFields, { fns }: ProviderTools) {
  return fns.and(provider.kind.in(LIMIT_ACCOUNT_KINDS), provider.login.some({ status: "active" }));
}

function listedAccount(provider: ProviderFields, { fns }: ProviderTools) {
  return fns.and(
    provider.kind.in(LIMIT_ACCOUNT_KINDS),
    fns.or(provider.login.some({ status: "active" }), provider.connect.some({ status: "active" })),
  );
}

const hydratedAt = new Map<string, number>();
const hydrating = new Map<string, Promise<void>>();
const nudgedAt = new Map<string, number>();
const observedAt = new Map<string, number>();
const streamedAt = new Map<string, number>();
const observedWrites = new Map<string, { at: number; windows: LimitWindow[] }>();
const observedChains = new Map<string, Promise<boolean>>();
const modelMarks = new Map<string, { at: number; resetsAt: string | null }>();

export function recordStreamTraffic(providerId: string, now = Date.now()): void {
  streamedAt.set(providerId, now);
}

export function isStreamingActive(providerId: string, now = Date.now(), windowMs = LIMITS_POLL_MS): boolean {
  const stream = streamedAt.get(providerId) ?? -Infinity;
  const observed = observedAt.get(providerId) ?? -Infinity;
  return Math.max(stream, observed) > now - windowMs;
}

type SnapshotRow = {
  providerId: string;
  limits: unknown;
  kickoffAt: Date | null;
  resets: unknown;
  resetsAt: Date | null;
  error: string;
  fetchedAt: Date | null;
  checkedAt: Date | null;
  nextAt: Date;
  retryAt: Date | null;
  failures: number;
  loginVersion: number;
  leaseUntil: Date | null;
  version: number;
};

function time(value: Date | null): number | null {
  return value ? value.getTime() : null;
}

function iso(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function json(value: object): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

export function snapshotLimitsOf(value: unknown): Pick<StoredLimitSnapshot, "limits" | "kickoffResets"> {
  const record = asRecord(value);
  if (!record || !Array.isArray(record.windows) || typeof record.fetchedAt !== "string") {
    return { limits: null, kickoffResets: [] };
  }
  const { kickoffResets, ...limits } = record;
  return { limits: limits as unknown as SubscriptionLimits, kickoffResets: Array.isArray(kickoffResets) ? kickoffResets : [] };
}

export function limitsOf(value: unknown): SubscriptionLimits | null {
  return snapshotLimitsOf(value).limits;
}

function storedLimitsJson(limits: SubscriptionLimits, kickoffResets: KickoffReset[]): JsonValue {
  return json(kickoffResets.length ? { ...limits, kickoffResets } : limits);
}

function resetsOf(value: unknown): ResetCredits | null {
  const record = asRecord(value);
  if (!record || typeof record.available !== "number" || typeof record.applicable !== "number") return null;
  return record as unknown as ResetCredits;
}

export function storedOf(row: SnapshotRow): StoredLimitSnapshot {
  return {
    providerId: row.providerId,
    ...snapshotLimitsOf(row.limits),
    kickoffAt: time(row.kickoffAt),
    resets: resetsOf(row.resets),
    resetsAt: time(row.resetsAt),
    error: row.error,
    fetchedAt: time(row.fetchedAt),
    checkedAt: time(row.checkedAt),
    nextAt: row.nextAt.getTime(),
    retryAt: time(row.retryAt),
    failures: row.failures,
    loginVersion: row.loginVersion,
    leaseUntil: time(row.leaseUntil),
    version: row.version,
  };
}

export function jittered(ms: number, random: () => number, spread = POLL_JITTER): number {
  return Math.round(ms * (1 + (random() * 2 - 1) * spread));
}

export function pollInterval(kind: string, streaming = false): number {
  return streaming && limitsFromHeaders(kind) ? HEADER_POLL_MS : LIMITS_POLL_MS;
}

export function manualRefreshGap(kind: string): number {
  return kind === "claude" ? CLAUDE_MANUAL_REFRESH_GAP_MS : MANUAL_REFRESH_GAP_MS;
}

export function nextPollAt(
  kind: string,
  limits: SubscriptionLimits | null,
  now: number,
  random: () => number = Math.random,
  streaming = false,
): number {
  const isStreaming =
    streaming || (limitsFromHeaders(kind) && limits !== null && now - observedTime(limits) < LIMITS_POLL_MS && !hasExhaustedQuota(limits, now));
  const interval = pollInterval(kind, isStreaming);
  const regular = now + jittered(interval, random);
  const recovery = accountRecoveryAt(limits, now);
  if (recovery === null) return regular;
  const afterReset = recovery + RESET_GRACE_MS + Math.round(random() * RESET_GRACE_JITTER_MS);
  return Math.max(now + MIN_POLL_GAP_MS, Math.min(regular, afterReset));
}

export function rateLimitWait(failures: number, retryAfterMs: number | null): number {
  const escalated = Math.min(MAX_RATE_LIMIT_WAIT_MS, RATE_LIMIT_WAIT_MS * 2 ** Math.max(0, failures - 1));
  return Math.max(retryAfterMs ?? 0, escalated);
}

export function failureDelay(failure: LimitFetchFailure, failures: number, random: () => number = Math.random): number {
  if (failure.code === RATE_LIMITED) {
    const wait = rateLimitWait(failures, failure.retryAfterMs);
    return wait + Math.round(random() * wait * RATE_LIMIT_JITTER);
  }
  const base = failure.code === "UPSTREAM_FAILED" ? ERROR_BACKOFF_MS : AUTH_BACKOFF_MS;
  return jittered(Math.min(MAX_BACKOFF_MS, base * 2 ** Math.max(0, failures - 1)), random);
}

function renewedLogin(snapshot: StoredLimitSnapshot, loginVersion: number): boolean {
  return snapshot.failures > 0 && snapshot.loginVersion !== loginVersion;
}

function retryBlocked(snapshot: StoredLimitSnapshot, now: number): boolean {
  return snapshot.retryAt !== null && snapshot.retryAt > now;
}

export function pollDue(snapshot: StoredLimitSnapshot | null, loginVersion: number, now: number): boolean {
  if (!snapshot) return true;
  if (retryBlocked(snapshot, now)) return false;
  return snapshot.nextAt <= now || renewedLogin(snapshot, loginVersion);
}

export function manualReadDue(kind: string, snapshot: StoredLimitSnapshot | null, loginVersion: number, now: number): boolean {
  if (!snapshot) return true;
  if (retryBlocked(snapshot, now)) return false;
  if (snapshot.checkedAt === null || snapshot.checkedAt <= now - manualRefreshGap(kind)) return true;
  return renewedLogin(snapshot, loginVersion);
}

export function failureCount(failure: LimitFetchFailure, previous: StoredLimitSnapshot | null): number {
  if (failure.code === RATE_LIMITED && previous?.error !== RATE_LIMITED) return 1;
  return (previous?.failures ?? 0) + 1;
}

function claimConditions(
  snapshot: SnapshotFields,
  { fns }: SnapshotTools,
  mode: LimitRefreshMode,
  kind: string,
  loginVersion: number,
  now: number,
) {
  const at = new Date(now);
  const free = fns.or(snapshot.leaseUntil.isNull(), snapshot.leaseUntil.lt(at));
  const open = fns.or(snapshot.retryAt.isNull(), snapshot.retryAt.lte(at));
  const renewed = fns.and(snapshot.failures.gt(0), snapshot.loginVersion.neq(loginVersion));
  if (mode.kind === "scheduled") return fns.and(free, open, fns.or(snapshot.nextAt.lte(at), renewed));
  if (mode.kind === "manual") {
    return fns.and(free, open, fns.or(snapshot.checkedAt.isNull(), snapshot.checkedAt.lte(new Date(now - manualRefreshGap(kind))), renewed));
  }
  if (mode.kind === "live") {
    const relinked = snapshot.loginVersion.neq(loginVersion);
    return fns.and(free, open, fns.or(snapshot.checkedAt.isNull(), snapshot.checkedAt.lte(new Date(now - LIVE_REFRESH_GAP_MS)), relinked));
  }
  const settled = fns.or(snapshot.failures.eq(0), snapshot.nextAt.lte(at), renewed);
  if (mode.maxAgeMs <= 0) return fns.and(free, open, settled);
  const stale = fns.or(snapshot.fetchedAt.isNull(), snapshot.fetchedAt.lt(new Date(now - mode.maxAgeMs)));
  return fns.and(free, open, stale, settled);
}

export async function readStoredSnapshot(providerId: string): Promise<StoredLimitSnapshot | null> {
  const row = await db.orm.public.ProviderLimitSnapshot.where({ providerId }).first();
  return row ? storedOf(row) : null;
}

async function loginVersionOf(providerId: string): Promise<number> {
  const row = await db.orm.public.ProviderLogin.where({ providerId }).select("version").first();
  return row?.version ?? -1;
}

async function claim(account: LimitPollAccount, mode: LimitRefreshMode, now: number): Promise<string | null> {
  try {
    await db.orm.public.ProviderLimitSnapshot.createAndCount([{ providerId: account.id, nextAt: new Date(now) }], {
      onConflict: "skip",
    });
  } catch (error) {
    if (isForeignKeyViolation(error)) return null;
    throw error;
  }
  const leaseToken = randomUUID();
  const claimed = await db.orm.public.ProviderLimitSnapshot.where({ providerId: account.id })
    .where((snapshot, tools) => claimConditions(snapshot, tools, mode, account.kind, account.loginVersion, now))
    .updateAndCount({ leaseUntil: new Date(now + LIMIT_LEASE_MS), leaseToken });
  return claimed ? leaseToken : null;
}

async function settledSnapshot(providerId: string, version: number, deadline: number): Promise<StoredLimitSnapshot | null> {
  for (;;) {
    const row = await readStoredSnapshot(providerId);
    if (!row || row.version !== version || row.leaseUntil === null || Date.now() >= deadline) return row;
    await sleep(LEASE_POLL_MS);
  }
}

function withPreviousObservation(
  kind: string,
  limits: SubscriptionLimits,
  previous: StoredLimitSnapshot | null,
  now: number,
): SubscriptionLimits {
  const observed = previous?.limits?.observedAt;
  if (!observed) return limits;
  if (!limitsFromTraffic(kind)) return { ...limits, observedAt: observed };
  const carried = observedWindowsBefore(previous.limits?.windows ?? [], limits.windows, now);
  return { ...limits, windows: [...carried, ...limits.windows], observedAt: observed };
}

type PlanChange = { from: string; to: string };

function planChangeOf(stored: StoredLimitSnapshot | null, fetched: SubscriptionLimits | null): PlanChange | null {
  const before = stored?.limits ?? null;
  return before && fetched && planChanged(before, fetched) ? { from: before.plan, to: fetched.plan } : null;
}

function withStoredKnowledge(kind: string, fetched: SubscriptionLimits, stored: StoredLimitSnapshot | null, now: number): SubscriptionLimits {
  const before = planChangeOf(stored, fetched) ? null : stored;
  const known = hidesIdleSession(kind) ? withKnownSession(fetched, before?.limits ?? null) : fetched;
  return withPreviousObservation(kind, known, before, now);
}

function observedDuringFetch(
  previous: StoredLimitSnapshot | null,
  latest: StoredLimitSnapshot | null,
): { windows: LimitWindow[]; at: number } | null {
  const observed = latest?.limits;
  if (!observed) return null;
  const before = previous?.limits ?? null;
  if (observedTime(observed) <= (before ? observedTime(before) : -Infinity)) return null;
  return { windows: observedWindowsSince(before?.windows ?? [], observed.windows), at: observedTime(observed) };
}

function withLatestObservation(
  kind: string,
  fetched: SubscriptionLimits,
  previous: StoredLimitSnapshot | null,
  latest: StoredLimitSnapshot | null,
  now: number,
): SubscriptionLimits {
  const limits = withStoredKnowledge(kind, fetched, latest, now);
  const observed = observedDuringFetch(previous, latest);
  return observed ? withObservedWindows(limits, observed.windows, observed.at) : limits;
}

function pausedPollAt(now: number, random: () => number, earliest = now): number {
  return Math.max(earliest, now + jittered(PAUSED_POLL_MS, random));
}

function windowKey(window: Pick<LimitWindow, "scope" | "exactScope" | "windowSeconds">): string {
  return `${window.windowSeconds}:${window.exactScope ? "exact" : "family"}:${window.scope}`;
}

function pendingKickoffResets(kind: string, previous: StoredLimitSnapshot, limits: SubscriptionLimits, now: number): KickoffReset[] {
  if (!startsWindows(kind) || !previous.limits || previous.fetchedAt === null || planChanged(previous.limits, limits)) return [];
  const since = Math.max(previous.kickoffAt ?? -Infinity, observedTime(limits));
  const readAt = Math.max(now, Date.parse(limits.fetchedAt));
  const resets = new Map(previous.kickoffResets.map((reset) => [windowKey(reset), reset]));
  for (const window of previous.limits.windows) {
    if (window.accountBucket || !window.resetsAt) continue;
    const at = Date.parse(window.resetsAt);
    if (at > since && at <= readAt) {
      const { scope, exactScope, windowSeconds } = window;
      resets.set(windowKey(window), { at, scope, exactScope, windowSeconds });
    }
  }
  if (!resets.size) return [];
  const readings = new Map(limits.windows.filter((window) => !window.accountBucket).map((window) => [windowKey(window), window]));
  return [...resets.values()].filter((reset) => {
    if (reset.at <= since) return false;
    const current = readings.get(windowKey(reset));
    if (!current) {
      return hidesIdleSession(kind) && limits.sessionWindow !== false && !reset.scope && reset.windowSeconds === CLAUDE_FIVE_HOUR_SECONDS;
    }
    return current.usedPercent === 0 && !current.limitReached && (!current.resetsAt || Date.parse(current.resetsAt) > readAt);
  });
}

function successData(account: LimitPollAccount, limits: SubscriptionLimits, previous: StoredLimitSnapshot, now: number, random: () => number) {
  const streaming = isStreamingActive(account.id, now);
  const nextAt = account.enabled ? nextPollAt(account.kind, limits, now, random, streaming) : pausedPollAt(now, random);
  const kickoffResets = pendingKickoffResets(account.kind, previous, limits, now);
  return {
    limits: storedLimitsJson(limits, kickoffResets),
    error: "",
    fetchedAt: new Date(now),
    checkedAt: new Date(now),
    failures: 0,
    retryAt: null,
    nextAt: new Date(nextAt),
    loginVersion: account.loginVersion,
  };
}

function failureData(
  account: LimitPollAccount,
  failure: LimitFetchFailure,
  previous: StoredLimitSnapshot | null,
  now: number,
  random: () => number,
) {
  const failures = failureCount(failure, previous);
  const limited = failure.code === RATE_LIMITED;
  const retryAt = now + failureDelay(failure, failures, random);
  return {
    error: failure.code,
    checkedAt: new Date(now),
    failures,
    retryAt: limited ? new Date(now + rateLimitWait(failures, failure.retryAfterMs)) : null,
    nextAt: new Date(account.enabled ? retryAt : pausedPollAt(now, random, retryAt)),
    loginVersion: account.loginVersion,
  };
}

function liftedByRead(cause: CooldownDetail | undefined, readAt: number): boolean {
  if (!cause) return true;
  if (cause.reason === "depleted" || cause.at > readAt) return false;
  const retryAt = cause.retryAt ?? 0;
  if (retryAt <= readAt) return true;
  return cause.reason === "limit" && retryAt - cause.at > LIMITS_POLL_MS;
}

async function clearRecoveredCooldowns(providerId: string, limits: SubscriptionLimits, now: number): Promise<void> {
  if (quotaExhausted(limits, "", now)) return;
  try {
    const routes = await db.orm.public.Deployment.where({ providerId }).select("id", "model").all();
    const available = routes.filter((route) => !quotaExhausted(limits, route.model, now)).map((route) => route.id);
    if (!available.length) return;
    const { clearCooldowns, cooldownDetails, cooldownEnds, rejectedCooldowns } = await import("@/lib/gateway/routing/provider-health");
    const cooling = await cooldownEnds(available, now);
    if (!cooling.size) return;
    const ids = [...cooling.keys()];
    const [rejected, details] = await Promise.all([rejectedCooldowns(ids, now), cooldownDetails(cooling)]);
    const recovered = ids.filter((id) => !rejected.has(id) && liftedByRead(details.get(id), now));
    if (recovered.length) await clearCooldowns(recovered, now);
  } catch (err) {
    logger.warn("subscription.clear_cooldown_failed", { providerId, ...errorFields(err) });
  }
}

type PollOutcome = {
  fetched: SubscriptionLimits | null;
  failure: LimitFetchFailure;
  previous: StoredLimitSnapshot | null;
};

async function storeFetched(
  account: LimitPollAccount,
  token: string,
  { fetched, failure, previous }: PollOutcome,
  now: number,
  random: () => number,
): Promise<{ limits: SubscriptionLimits | null; written: boolean; planChange: PlanChange | null }> {
  let latest = previous;
  let limits = fetched && withLatestObservation(account.kind, fetched, previous, latest, now);
  for (let attempt = 0; latest && attempt < POLL_WRITE_ATTEMPTS; attempt++) {
    const planChange = planChangeOf(latest, fetched);
    const data = limits ? successData(account, limits, latest, now, random) : failureData(account, failure, latest, now, random);
    const written = await atomic.increment(
      db,
      "ProviderLimitSnapshot",
      { providerId: account.id, leaseToken: token, version: latest.version },
      { version: 1 },
      {
        ...data,
        ...(planChange ? { resetsAt: null, kickoffAt: null } : {}),
        leaseUntil: null,
        leaseToken: "",
      },
    );
    if (written) return { limits, written: true, planChange };
    latest = await readStoredSnapshot(account.id);
    limits = fetched && withLatestObservation(account.kind, fetched, previous, latest, now);
  }
  return { limits, written: false, planChange: null };
}

function dropLocalState(providerId: string): void {
  for (const local of [hydratedAt, nudgedAt, observedAt, streamedAt, observedWrites, modelMarks]) local.delete(providerId);
}

async function followPlanChange(account: LimitPollAccount, change: PlanChange): Promise<void> {
  logger.info("subscription.plan_changed", { providerId: account.id, kind: account.kind, from: change.from, to: change.to });
  try {
    await writeAudit({
      actor: "worker",
      action: "provider.plan_change",
      objectType: "provider",
      objectId: account.id,
      before: { plan: change.from },
      after: { kind: account.kind, plan: change.to },
    });
  } catch (err) {
    logger.warn("subscription.plan_audit_failed", { providerId: account.id, ...errorFields(err) });
  }
  try {
    const { scheduleCatalogTask } = await import("@/lib/gateway/catalog/catalog-tasks");
    await scheduleCatalogTask({ task: "provider", providerId: account.id });
  } catch (err) {
    logger.warn("subscription.plan_catalog_failed", { providerId: account.id, ...errorFields(err) });
  }
}

async function releaseClaim(providerId: string, token: string): Promise<void> {
  try {
    await db.orm.public.ProviderLimitSnapshot.where({ providerId, leaseToken: token }).updateAndCount({
      leaseUntil: null,
      leaseToken: "",
    });
  } catch (err) {
    logger.warn("subscription.limits_release_failed", { providerId, ...errorFields(err) });
  }
}

async function fetchHeld(
  account: LimitPollAccount,
  token: string,
  live: boolean,
  now: number,
  random: () => number,
): Promise<LimitRefreshResult> {
  let stored = false;
  try {
    const previous = await readStoredSnapshot(account.id);
    let fetched: SubscriptionLimits | null = null;
    let failure: LimitFetchFailure | null = null;
    try {
      fetched = await fetchSubscriptionLimits(account, { live });
      if (!fetched) failure = { code: "UPSTREAM_FAILED", retryAfterMs: null };
    } catch (error) {
      failure = limitFailure(error);
      logger.warn("subscription.limits_failed", {
        providerId: account.id,
        kind: account.kind,
        code: failure.code,
        ...(error instanceof LimitsFetchError ? {} : errorFields(error)),
      });
    }
    const { limits, written, planChange } = await storeFetched(
      account,
      token,
      { fetched, failure: failure ?? { code: "UPSTREAM_FAILED", retryAfterMs: null }, previous },
      now,
      random,
    );
    stored = written;
    if (planChange) {
      forgetAccountChecks(account.id);
      dropLocalState(account.id);
    }
    if (limits) {
      rememberLimits(account.id, limits);
      if (written) await clearRecoveredCooldowns(account.id, limits, now);
    }
    if (written) notifyLive("limits");
    if (planChange) await followPlanChange(account, planChange);
    return { status: "fetched", limits, failure, snapshot: await readStoredSnapshot(account.id) };
  } finally {
    if (!stored) await releaseClaim(account.id, token);
  }
}

export async function refreshLimits(
  account: LimitPollAccount,
  mode: LimitRefreshMode,
  options: { now?: number; random?: () => number } = {},
): Promise<LimitRefreshResult> {
  const now = options.now ?? Date.now();
  const token = await claim(account, mode, now);
  if (token) return fetchHeld(account, token, mode.kind === "live", now, options.random ?? Math.random);
  const snapshot = await readStoredSnapshot(account.id);
  if (!snapshot) return { status: "gone", limits: null, failure: null, snapshot: null };
  const busy = snapshot.leaseUntil !== null && snapshot.leaseUntil >= now;
  if (!busy) return { status: "skipped", limits: snapshot.limits, failure: null, snapshot };
  if (mode.kind === "scheduled") return { status: "busy", limits: snapshot.limits, failure: null, snapshot };
  const settled = await settledSnapshot(account.id, snapshot.version, Date.now() + LEASE_WAIT_MS);
  return { status: "busy", limits: settled?.limits ?? null, failure: null, snapshot: settled };
}

function recentLimits(providerId: string, stored: StoredLimitSnapshot | null): SubscriptionLimits | null {
  if (!stored?.limits || stored.fetchedAt === null) return null;
  rememberLimits(providerId, stored.limits);
  return limitsSnapshot(providerId);
}

export async function freshLimits(provider: LimitAccount, maxAgeMs: number): Promise<SubscriptionLimits | null> {
  const now = Date.now();
  const recent = recentLimits(provider.id, await readStoredSnapshot(provider.id));
  if (recent && now - limitsUpdatedAt(recent) < maxAgeMs) return recent;
  const account = { ...provider, enabled: true, loginVersion: await loginVersionOf(provider.id) };
  const result = await refreshLimits(account, { kind: "fresh", maxAgeMs }, { now });
  if (result.failure) throw new LimitsFetchError(result.failure.code, result.failure.retryAfterMs);
  if (result.limits) rememberLimits(provider.id, result.limits);
  return result.limits;
}

export async function pollAccounts(
  options: { includePaused?: boolean } = {},
): Promise<(LimitPollAccount & { snapshot: StoredLimitSnapshot | null })[]> {
  const accounts = db.orm.public.ProviderConnection.where(activeAccount);
  const rows = await (options.includePaused ? accounts : accounts.where({ enabled: true }))
    .select("id", "kind", "apiKey", "enabled")
    .include("login", (login) => login.select("version"))
    .include("limitSnapshot")
    .all();
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    apiKey: row.apiKey,
    enabled: row.enabled,
    loginVersion: row.login?.version ?? -1,
    snapshot: row.limitSnapshot ? storedOf(row.limitSnapshot) : null,
  }));
}

export function snapshotView(kind: string, stored: StoredLimitSnapshot, state: ResetState | null, now: number): LimitSnapshot {
  const limits = stored.limits ? { ...stored.limits, resetCredits: resetCreditsView(kind, stored.limits, stored.resets, state, now) } : null;
  return {
    id: stored.providerId,
    limits,
    error: stored.error,
    version: stored.version,
    checkedAt: iso(stored.checkedAt),
    nextAt: iso(stored.nextAt),
    retryAt: stored.retryAt !== null && stored.retryAt > now ? iso(stored.retryAt) : null,
  };
}

async function resetStates(providerIds: string[]): Promise<Map<string, ResetState>> {
  if (!providerIds.length) return new Map();
  const rows = await db.orm.public.Setting.where((setting) => setting.key.in(providerIds.map(resetStateKey))).all();
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  return new Map(providerIds.map((id) => [id, parseResetState(byKey.get(resetStateKey(id)), id)]));
}

export async function readLimitSnapshots(providerIds?: string[], now = Date.now()): Promise<LimitSnapshot[]> {
  if (providerIds && !providerIds.length) return [];
  const listed = db.orm.public.ProviderLimitSnapshot.where((snapshot, { fns }) =>
    fns.and(snapshot.checkedAt.isNotNull(), snapshot.provider.some(listedAccount)),
  );
  const found = await (providerIds ? listed.where((snapshot) => snapshot.providerId.in(providerIds)) : listed)
    .include("provider", (provider) => provider.select("kind"))
    .all();
  const rows = found.flatMap(({ provider, ...row }) => (provider ? [{ ...row, kind: provider.kind }] : []));
  const states = await resetStates(rows.filter((row) => isResetKind(row.kind)).map((row) => row.providerId));
  return rows.map((row) => snapshotView(row.kind, storedOf(row), states.get(row.providerId) ?? null, now));
}

export async function readLimitSnapshot(providerId: string, now = Date.now()): Promise<LimitSnapshot | null> {
  const [stored, provider] = await Promise.all([
    readStoredSnapshot(providerId),
    db.orm.public.ProviderConnection.where({ id: providerId }).select("kind").first(),
  ]);
  if (!stored || !provider || stored.checkedAt === null) return null;
  const state = isResetKind(provider.kind)
    ? parseResetState((await db.orm.public.Setting.where({ key: resetStateKey(providerId) }).first())?.value, providerId)
    : null;
  return snapshotView(provider.kind, stored, state, now);
}

export async function limitVersions(): Promise<Map<string, number>> {
  const rows = await db.orm.public.ProviderLimitSnapshot.where((snapshot, { fns }) =>
    fns.and(snapshot.checkedAt.isNotNull(), snapshot.provider.some(listedAccount)),
  )
    .select("providerId", "version")
    .all();
  return new Map(rows.map((row) => [row.providerId, row.version]));
}

export async function storeResetView(providerId: string, view: ResetCredits | null, at: number): Promise<void> {
  const written = await atomic.increment(
    db,
    "ProviderLimitSnapshot",
    { providerId },
    { version: 1 },
    { resets: view ? json(view) : null, resetsAt: new Date(at) },
  );
  if (written) notifyLive("limits");
}

export async function expireResetView(providerId: string): Promise<void> {
  await db.orm.public.ProviderLimitSnapshot.where({ providerId }).updateAndCount({ resetsAt: null });
}

export async function touchLimitSnapshot(providerId: string): Promise<void> {
  const written = await atomic.increment(db, "ProviderLimitSnapshot", { providerId }, { version: 1 });
  if (written) notifyLive("limits");
}

async function hydrate(providerIds: string[], now: number): Promise<void> {
  try {
    const rows = await db.orm.public.ProviderLimitSnapshot.where((snapshot) => snapshot.providerId.in(providerIds))
      .select("providerId", "limits", "fetchedAt")
      .all();
    for (const row of rows) {
      const limits = row.fetchedAt ? limitsOf(row.limits) : null;
      if (limits) rememberLimits(row.providerId, limits);
      else if (!row.fetchedAt) dropCachedLimits(row.providerId);
    }
  } catch (err) {
    logger.warn("subscription.limits_hydrate_failed", errorFields(err));
  } finally {
    for (const id of providerIds) {
      hydratedAt.set(id, now);
      hydrating.delete(id);
    }
  }
}

export async function hydrateLimits(providerIds: string[], now = Date.now()): Promise<void> {
  const waits: Promise<void>[] = [];
  const stale: string[] = [];
  for (const id of new Set(providerIds)) {
    const pending = hydrating.get(id);
    if (pending) waits.push(pending);
    else if (now - (hydratedAt.get(id) ?? -Infinity) >= HYDRATE_MS) stale.push(id);
  }
  if (stale.length) {
    const read = hydrate(stale, now);
    for (const id of stale) hydrating.set(id, read);
    waits.push(read);
  }
  await Promise.all(waits);
}

export async function restartLimits(providerId: string, now = Date.now()): Promise<void> {
  forgetAccountChecks(providerId);
  dropLocalState(providerId);
  const written = await atomic.increment(
    db,
    "ProviderLimitSnapshot",
    { providerId },
    { version: 1 },
    { error: "", failures: 0, fetchedAt: null, resetsAt: null, nextAt: new Date(now), leaseUntil: null, leaseToken: "" },
  );
  if (written) notifyLive("limits");
}

export function nudgeLimits(providerId: string, kind: string, now = Date.now()): void {
  if (now - (observedAt.get(providerId) ?? -Infinity) < NUDGE_GAP_MS) return;
  if (now - (nudgedAt.get(providerId) ?? -Infinity) < NUDGE_GAP_MS) return;
  nudgedAt.set(providerId, now);
  void Promise.resolve()
    .then(() =>
      db.orm.public.ProviderLimitSnapshot.where({ providerId })
        .where((snapshot, { fns }) =>
          fns.and(
            snapshot.nextAt.gt(new Date(now)),
            snapshot.checkedAt.lte(new Date(now - manualRefreshGap(kind))),
            fns.or(snapshot.retryAt.isNull(), snapshot.retryAt.lte(new Date(now))),
          ),
        )
        .updateAndCount({ nextAt: new Date(now) }),
    )
    .catch((err: unknown) => {
      logger.warn("subscription.limits_nudge_failed", { providerId, ...errorFields(err) });
    });
}

export async function usageBlockedUntil(providerId: string, now: number): Promise<number | null> {
  const stored = await readStoredSnapshot(providerId);
  return stored?.retryAt != null && stored.retryAt > now ? stored.retryAt : null;
}

export async function blockUsageReads(
  providerId: string,
  retryAfterMs: number | null,
  now: number,
  random: () => number = Math.random,
): Promise<number | null> {
  const stored = await readStoredSnapshot(providerId);
  if (!stored) return null;
  const failure: LimitFetchFailure = { code: RATE_LIMITED, retryAfterMs };
  const failures = failureCount(failure, stored);
  const retryAt = Math.max(now + rateLimitWait(failures, retryAfterMs), stored.retryAt ?? 0);
  const nextAt = Math.max(stored.nextAt, retryAt, now + failureDelay(failure, failures, random));
  const written = await atomic.increment(
    db,
    "ProviderLimitSnapshot",
    { providerId },
    { version: 1 },
    { error: RATE_LIMITED, failures, retryAt: new Date(retryAt), nextAt: new Date(nextAt) },
  );
  if (written) notifyLive("limits");
  return retryAt;
}

function observedBase(now: number): SubscriptionLimits {
  return { plan: "", windows: [], credits: null, resetCredits: null, extraUsage: null, fetchedAt: new Date(now).toISOString() };
}

function trafficPollAt(stored: StoredLimitSnapshot, limits: SubscriptionLimits, now: number): number | null {
  if (stored.fetchedAt === null || stored.failures > 0) return null;
  const recovery = accountRecoveryAt(limits, now);
  if (recovery !== null && recovery + RESET_GRACE_MS < now + HEADER_POLL_MS) {
    const afterReset = recovery + RESET_GRACE_MS;
    const target = Math.max(now + MIN_POLL_GAP_MS, afterReset);
    return target !== stored.nextAt ? target : null;
  }
  const at = Math.min(stored.fetchedAt + HEADER_FULL_READ_MS, now + HEADER_POLL_MS);
  return at > stored.nextAt ? at : null;
}

export async function storeObservedLimits(providerId: string, windows: LimitWindow[], now: number, session?: boolean): Promise<boolean> {
  for (let attempt = 0; attempt < OBSERVED_WRITE_ATTEMPTS; attempt++) {
    const stored = await readStoredSnapshot(providerId);
    if (!stored) return false;
    const base = stored.limits ?? observedBase(now);
    const merged = withSessionEvidence(withObservedWindows(base, windows, now), session, now);
    const changed =
      !stored.limits || merged.sessionWindow !== base.sessionWindow || observedChanged(base.windows, merged.windows.filter(isObservedWindow));
    if (!changed && now - observedTime(base) < OBSERVED_WRITE_GAP_MS) return false;
    const pushTo = windows.length ? trafficPollAt(stored, merged, now) : null;
    const written = await atomic.increment(
      db,
      "ProviderLimitSnapshot",
      { providerId, version: stored.version },
      { version: 1 },
      { limits: json(merged), ...(pushTo !== null ? { nextAt: new Date(pushTo) } : {}) },
    );
    if (!written) continue;
    if (stored.fetchedAt !== null) rememberLimits(providerId, merged);
    notifyLive("limits");
    return true;
  }
  return false;
}

function sharedSignature(limits: SubscriptionLimits | null): string {
  if (!limits) return "";
  return JSON.stringify([
    limits.plan,
    limits.fetchedAt,
    limits.observedAt ?? "",
    limits.windows.map((window) => [
      window.key ?? "",
      window.scope,
      window.exactScope === true,
      window.accountBucket ?? "",
      window.label ?? "",
      window.usedPercent,
      window.windowSeconds,
      window.resetsAt,
      window.limitReached,
    ]),
  ]);
}

export async function storeSharedLimits(providerId: string, limits: SubscriptionLimits | null, now: number): Promise<boolean> {
  const stored = await readStoredSnapshot(providerId);
  const at = new Date(now);
  const current = stored && stored.fetchedAt !== null ? stored.limits : null;
  if (stored && !stored.error && sharedSignature(current) === sharedSignature(limits)) {
    await db.orm.public.ProviderLimitSnapshot.where({ providerId }).updateAndCount({ checkedAt: at });
    return false;
  }
  await atomic.upsertIncrement(db, "ProviderLimitSnapshot", {
    create: {
      providerId,
      limits: limits ? json(limits) : null,
      fetchedAt: limits ? at : null,
      checkedAt: at,
      nextAt: at,
      version: 1,
    } as RowInput<"ProviderLimitSnapshot">,
    conflictOn: { providerId },
    set: {
      ...(limits ? { limits: json(limits) } : {}),
      error: "",
      failures: 0,
      fetchedAt: limits ? at : null,
      checkedAt: at,
    },
    add: { version: 1 },
  });
  dropCachedLimits(providerId);
  if (limits) {
    rememberLimits(providerId, limits);
    if (!current || hasExhaustedQuota(current, now)) await clearRecoveredCooldowns(providerId, limits, now);
  }
  notifyLive("limits");
  return true;
}

function observedWriteDue(last: { at: number; windows: LimitWindow[] } | undefined, windows: LimitWindow[], now: number) {
  if (!last || observedFlipped(last.windows, windows)) return true;
  if (now - last.at < OBSERVED_WRITE_GAP_MS) return false;
  return observedChanged(last.windows, windows) || now - last.at >= OBSERVED_REFRESH_MS;
}

function observeFailed(providerId: string, err: unknown): false {
  logger.warn("subscription.limits_observe_failed", { providerId, ...errorFields(err) });
  return false;
}

function queueObservedWrite(providerId: string, write: () => Promise<boolean>): Promise<boolean> {
  const chain: Promise<boolean> = (observedChains.get(providerId) ?? Promise.resolve(false))
    .then(write)
    .catch((err: unknown) => observeFailed(providerId, err))
    .finally(() => {
      if (observedChains.get(providerId) === chain) observedChains.delete(providerId);
    });
  observedChains.set(providerId, chain);
  return chain;
}

export async function storeModelLimit(providerId: string, reached: LimitWindow, now: number): Promise<boolean> {
  for (let attempt = 0; attempt < OBSERVED_WRITE_ATTEMPTS; attempt++) {
    const stored = await readStoredSnapshot(providerId);
    const marked = stored?.limits ? withModelLimitReached(stored.limits, reached, now) : null;
    if (!stored || !marked) return false;
    const written = await atomic.increment(
      db,
      "ProviderLimitSnapshot",
      { providerId, version: stored.version },
      { version: 1 },
      { limits: storedLimitsJson(marked, stored.kickoffResets) },
    );
    if (!written) continue;

    if (stored.fetchedAt !== null) rememberLimits(providerId, marked);
    notifyLive("limits");
    return true;
  }
  return false;
}

function markModelLimit(providerId: string, reached: LimitWindow, now: number): Promise<boolean> {
  const cached = limitsSnapshot(providerId);
  const marked = cached ? withModelLimitReached(cached, reached, now) : null;
  const last = modelMarks.get(providerId);
  const repeated = last !== undefined && last.resetsAt === reached.resetsAt && now - last.at < OBSERVED_REFRESH_MS;
  if (repeated && !marked) return Promise.resolve(false);
  modelMarks.set(providerId, { at: now, resetsAt: reached.resetsAt });
  if (marked) rememberLimits(providerId, marked);
  return queueObservedWrite(providerId, () => storeModelLimit(providerId, reached, now));
}

export function observeClaudeLimits(providerId: string, headers: Headers, now = Date.now()): Promise<boolean> {
  try {
    const windows = claudeHeaderWindows(headers);
    const plan = observeLimitWindows(providerId, windows, now, claudeSessionEvidence(headers, windows));
    const reached = claudeModelLimitReached(headers);
    if (!reached) return plan;
    return Promise.all([plan, markModelLimit(providerId, reached, now)]).then(([windows, model]) => windows || model);
  } catch (err) {
    return Promise.resolve(observeFailed(providerId, err));
  }
}

export function observeCodexLimits(providerId: string, headers: Headers, now = Date.now()): Promise<boolean> {
  try {
    return observeLimitWindows(providerId, codexHeaderWindows(headers, now), now);
  } catch (err) {
    return Promise.resolve(observeFailed(providerId, err));
  }
}

export function observeLimitWindows(providerId: string, windows: LimitWindow[], now = Date.now(), session?: boolean): Promise<boolean> {
  try {
    if (!windows.length && session !== true) return Promise.resolve(false);
    if (windows.length) observedAt.set(providerId, now);
    const cached = limitsSnapshot(providerId);
    const merged = cached ? withSessionEvidence(withObservedWindows(cached, windows, now), session, now) : null;
    if (merged) rememberLimits(providerId, merged);
    const learned = merged !== null && merged.sessionWindow !== cached?.sessionWindow;
    if (!learned && !observedWriteDue(observedWrites.get(providerId), windows, now)) return Promise.resolve(false);
    observedWrites.set(providerId, { at: now, windows });
    return queueObservedWrite(providerId, () => storeObservedLimits(providerId, windows, now, session));
  } catch (err) {
    return Promise.resolve(observeFailed(providerId, err));
  }
}
