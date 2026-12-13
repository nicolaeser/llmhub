import "server-only";
import { z } from "zod";
import { errorFields } from "@/lib/logging/format";
import { parseJsonOrNull } from "@/lib/utils/json";
import { redisUrl } from "@/lib/jobs/connection";
import { logger } from "@/lib/logging/logger";
import { sharedRedis, withRedisTimeout } from "@/lib/redis/client";
import type {
  AdaptiveLimit,
  CooldownCause,
  CooldownDetail,
  HealthBackend,
  HealthCounts,
  DeploymentHealthState,
  HealthSummary,
} from "@/types/provider-health";

export const COOLDOWN_MS = 15_000;
export const MAX_LIMIT_COOLDOWN_MS = 7 * 24 * 60 * 60_000;
export const HEALTH_RETENTION_MINUTES = 60;
export const LATENCY_BOUNDS_MS = [
  50, 100, 200, 300, 500, 750, 1_000, 1_500, 2_000, 3_000, 5_000, 7_500, 10_000, 15_000, 20_000,
  30_000, 45_000, 60_000, 90_000, 120_000, 180_000, 300_000,
] as const;
export const ADAPTIVE_LIMIT_TTL_MS = 10 * 60_000;
export const ADAPTIVE_MIN_LIMIT = 1;
const ADAPTIVE_DECREASE = 0.5;
const ALLOWED_FAILS = 2;
const MINUTE_MS = 60_000;
const MINUTE_TTL_SECONDS = (HEALTH_RETENTION_MINUTES + 2) * 60;
const KEY_PREFIX = "llmhub:health:v1";

type HealthMemory = {
  failCount: Map<string, number>;
  cooldownUntil: Map<string, number>;
  minutes: Map<number, Map<string, number>>;
};

const globalForHealth = globalThis as unknown as {
  __llmhubProviderHealth?: HealthMemory;
  __llmhubCooldownDetails?: Map<string, CooldownDetail>;
  __llmhubRejectedUntil?: Map<string, number>;
  __llmhubAdaptiveLimits?: Map<string, AdaptiveLimit>;
};

function memory(): HealthMemory {
  globalForHealth.__llmhubProviderHealth ??= {
    failCount: new Map(),
    cooldownUntil: new Map(),
    minutes: new Map(),
  };
  return globalForHealth.__llmhubProviderHealth;
}

function localDetails(): Map<string, CooldownDetail> {
  globalForHealth.__llmhubCooldownDetails ??= new Map();
  return globalForHealth.__llmhubCooldownDetails;
}

function rejectedUntil(): Map<string, number> {
  globalForHealth.__llmhubRejectedUntil ??= new Map();
  return globalForHealth.__llmhubRejectedUntil;
}

function minuteKey(minute: number): string {
  return `${KEY_PREFIX}:minute:${minute}`;
}

function cooldownKey(id: string): string {
  return `${KEY_PREFIX}:cooldown:${id}`;
}

function detailKey(id: string): string {
  return `${KEY_PREFIX}:detail:${id}`;
}

function clearedKey(id: string): string {
  return `${KEY_PREFIX}:cleared:${id}`;
}

function rejectedKey(id: string): string {
  return `${KEY_PREFIX}:rejected:${id}`;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function latencyBucket(ms: number): number {
  const index = LATENCY_BOUNDS_MS.findIndex((bound) => ms <= bound);
  return index === -1 ? LATENCY_BOUNDS_MS.length : index;
}

export function latencyPercentile(histogram: number[], p: number): number | null {
  const total = histogram.reduce((sum, n) => sum + n, 0);
  if (!total) return null;
  const rank = (p / 100) * total;
  let seen = 0;
  for (let index = 0; index < histogram.length; index++) {
    const n = histogram[index] ?? 0;
    if (!n) continue;
    if (seen + n >= rank) {
      const lower = index === 0 ? 0 : LATENCY_BOUNDS_MS[index - 1]!;
      const upper = LATENCY_BOUNDS_MS[index];
      if (upper === undefined) return lower;
      return lower + ((upper - lower) * Math.max(0, rank - seen)) / n;
    }
    seen += n;
  }
  return LATENCY_BOUNDS_MS[LATENCY_BOUNDS_MS.length - 1];
}

export function summarizeHealth(counts: HealthCounts): HealthSummary {
  const attempts = counts.ok + counts.fail;
  return {
    attempts,
    failures: counts.fail,
    errorRate: attempts ? counts.fail / attempts : 0,
    p50: latencyPercentile(counts.latency, 50),
    p95: latencyPercentile(counts.latency, 95),
    trips: counts.trips,
  };
}

function emptyCounts(): HealthCounts {
  return { ok: 0, fail: 0, trips: 0, latency: new Array(LATENCY_BOUNDS_MS.length + 1).fill(0) };
}

export function foldHealth(hashes: Record<string, string | number>[]): Map<string, HealthCounts> {
  const out = new Map<string, HealthCounts>();
  for (const hash of hashes) {
    for (const [field, raw] of Object.entries(hash)) {
      const split = field.lastIndexOf("|");
      const n = Number(raw);
      if (split <= 0 || !Number.isFinite(n)) continue;
      const id = field.slice(0, split);
      const metric = field.slice(split + 1);
      const counts = out.get(id) ?? emptyCounts();
      if (metric === "ok") counts.ok += n;
      else if (metric === "fail") counts.fail += n;
      else if (metric === "trip") counts.trips += n;
      else if (metric.startsWith("l")) {
        const bucket = Number(metric.slice(1));
        if (Number.isInteger(bucket) && bucket >= 0 && bucket < counts.latency.length) {
          counts.latency[bucket]! += n;
        }
      }
      out.set(id, counts);
    }
  }
  return out;
}

function countInMemory(fields: string[], minute: number): void {
  const minutes = memory().minutes;
  const slot = minutes.get(minute) ?? new Map<string, number>();
  for (const field of fields) slot.set(field, (slot.get(field) ?? 0) + 1);
  minutes.set(minute, slot);
  for (const known of minutes.keys()) {
    if (known <= minute - HEALTH_RETENTION_MINUTES) minutes.delete(known);
  }
}

async function countShared(fields: string[], minute: number): Promise<void> {
  const redis = await sharedRedis();
  if (redis) {
    const key = minuteKey(minute);
    try {
      await withRedisTimeout(
        Promise.all([
          ...fields.map((field) => redis.hincrby(key, field, 1)),
          redis.expire(key, MINUTE_TTL_SECONDS),
        ]),
      );
      return;
    } catch (err) {
      logger.warn("provider_health.redis_fallback", { err: errText(err) });
    }
  }
  countInMemory(fields, minute);
}

function count(fields: string[], now: number): void {
  const minute = Math.floor(now / MINUTE_MS);
  if (!redisUrl()) {
    countInMemory(fields, minute);
    return;
  }
  void countShared(fields, minute);
}

const sharedDetail = z.object({
  until: z.number(),
  at: z.number().int().min(0).max(8_640_000_000_000_000),
  status: z.number().int().min(100).max(599).nullable(),
  retryAt: z.number().nullable(),
  reason: z.enum(["limit", "rejected", "depleted", "model", "signed_out", "connection", "transient"]),
});

export async function cooldownDetails(ends: Map<string, number>): Promise<Map<string, CooldownDetail>> {
  const details = new Map<string, CooldownDetail>();
  for (const [id, until] of ends) {
    const local = localDetails().get(id);
    if (local && memory().cooldownUntil.get(id) === until) details.set(id, local);
  }
  if (!ends.size || !redisUrl()) return details;
  const redis = await sharedRedis();
  if (!redis) return details;
  const ids = [...ends.keys()];
  try {
    const values = await withRedisTimeout(redis.mget(ids.map(detailKey)));
    values.forEach((value, index) => {
      if (!value) return;
      const parsed = sharedDetail.safeParse(parseJsonOrNull(value));
      const id = ids[index]!;
      if (!parsed.success || parsed.data.until !== ends.get(id)) return;
      const { at, reason, status, retryAt } = parsed.data;
      if (at >= (details.get(id)?.at ?? 0)) details.set(id, { at, reason, status, retryAt });
    });
  } catch (err) {
    logger.warn("provider_health.redis_fallback", errorFields(err));
  }
  return details;
}

async function shareCooldown(id: string, until: number, detail: CooldownDetail): Promise<void> {
  const redis = await sharedRedis();
  if (!redis) return;
  try {
    const ttlMs = Math.max(1, Math.ceil(until - detail.at));
    await withRedisTimeout(Promise.all([
      redis.set(cooldownKey(id), String(until), "PX", ttlMs),
      redis.set(detailKey(id), JSON.stringify({ ...detail, until }), "PX", ttlMs),
    ]));
  } catch (err) {
    logger.warn("provider_health.redis_fallback", { err: errText(err) });
  }
}

export function recordSuccess(id: string, latencyMs?: number, now = Date.now()): void {
  memory().failCount.delete(id);
  const fields = [`${id}|ok`];
  if (latencyMs != null && latencyMs >= 0) fields.push(`${id}|l${latencyBucket(latencyMs)}`);
  count(fields, now);
}

export function recordUncooledFailure(id: string, now = Date.now()): void {
  count([`${id}|fail`], now);
}

async function shareRejection(id: string, until: number, now: number): Promise<void> {
  const redis = await sharedRedis();
  if (!redis) return;
  try {
    await withRedisTimeout(redis.set(rejectedKey(id), String(until), "PX", Math.max(1, Math.ceil(until - now))));
  } catch (err) {
    logger.warn("provider_health.redis_fallback", { err: errText(err) });
  }
}

export function recordRejection(
  id: string,
  until: number,
  now = Date.now(),
  cause: CooldownCause = { reason: "rejected", status: null },
): void {
  recordFailure(id, now, until, cause);
  const held = memory().cooldownUntil.get(id) ?? until;
  rejectedUntil().set(id, held);
  if (redisUrl()) void shareRejection(id, held, now);
}

export async function rejectedCooldowns(ids: string[], now = Date.now()): Promise<Set<string>> {
  const rejected = new Set(ids.filter((id) => (rejectedUntil().get(id) ?? 0) > now));
  if (!ids.length || !redisUrl()) return rejected;
  const redis = await sharedRedis();
  if (!redis) return rejected;
  try {
    const shared = await withRedisTimeout(redis.mget(ids.map(rejectedKey)));
    shared.forEach((value, index) => {
      if (Number(value) > now) rejected.add(ids[index]!);
    });
  } catch (err) {
    logger.warn("provider_health.redis_fallback", { err: errText(err) });
  }
  return rejected;
}

export function recordFailure(
  id: string,
  now = Date.now(),
  retryAt: number | null = null,
  cause: CooldownCause = { reason: "transient", status: null },
): void {
  const state = memory();
  const fails = (state.failCount.get(id) ?? 0) + 1;
  const fields = [`${id}|fail`];
  const limited = retryAt != null && retryAt > now;
  if (limited || fails >= ALLOWED_FAILS) {
    const until = limited ? Math.min(retryAt, now + MAX_LIMIT_COOLDOWN_MS) : now + COOLDOWN_MS;
    state.failCount.delete(id);
    state.cooldownUntil.set(id, until);
    const detail = { at: now, reason: cause.reason, status: cause.status, retryAt: cause.retryAt ?? null };
    localDetails().set(id, detail);
    fields.push(`${id}|trip`);
    if (redisUrl()) void shareCooldown(id, until, detail);
  } else {
    state.failCount.set(id, fails);
  }
  count(fields, now);
}

function forgetLocalCooldown(id: string): void {
  memory().cooldownUntil.delete(id);
  localDetails().delete(id);
  rejectedUntil().delete(id);
}

export async function cooldownEnds(ids: string[], now = Date.now()): Promise<Map<string, number>> {
  const local = memory().cooldownUntil;
  const ends = new Map<string, number>();
  for (const id of ids) {
    const until = local.get(id) ?? 0;
    if (until > now) ends.set(id, until);
  }
  if (!ids.length || !redisUrl()) return ends;
  const redis = await sharedRedis();
  if (!redis) return ends;
  const held = [...ends.keys()];
  try {
    const [cleared, shared] = await withRedisTimeout(
      Promise.all([
        held.length ? redis.mget(held.map(clearedKey)) : Promise.resolve([]),
        redis.mget(ids.map(cooldownKey)),
      ]),
    );
    cleared.forEach((value, index) => {
      const id = held[index]!;
      if (value !== null && Number(value) >= (localDetails().get(id)?.at ?? 0)) {
        forgetLocalCooldown(id);
        ends.delete(id);
      }
    });
    shared.forEach((value, index) => {
      const until = Number(value);
      const id = ids[index]!;
      if (until > now) ends.set(id, Math.max(ends.get(id) ?? 0, until));
    });
  } catch (err) {
    logger.warn("provider_health.redis_fallback", { err: errText(err) });
  }
  return ends;
}

export async function coolingDown(ids: string[], now = Date.now()): Promise<Set<string>> {
  return new Set((await cooldownEnds(ids, now)).keys());
}

export async function clearCooldowns(ids: string[], now = Date.now()): Promise<void> {
  for (const id of ids) {
    memory().failCount.delete(id);
    forgetLocalCooldown(id);
  }
  if (!ids.length || !redisUrl()) return;
  const redis = await sharedRedis();
  if (!redis) return;
  try {
    await withRedisTimeout(
      Promise.all([
        redis.del(...ids.map(cooldownKey), ...ids.map(rejectedKey), ...ids.map(detailKey)),
        ...ids.map((id) => redis.set(clearedKey(id), String(now), "PX", MAX_LIMIT_COOLDOWN_MS)),
      ]),
    );
  } catch (err) {
    logger.warn("provider_health.redis_fallback", { err: errText(err) });
  }
}

export async function deploymentHealth(
  ids: string[],
  minutes: number,
  now = Date.now(),
): Promise<{ backend: HealthBackend; states: Map<string, DeploymentHealthState> }> {
  const span = Math.min(HEALTH_RETENTION_MINUTES, Math.max(1, Math.trunc(minutes) || 1));
  const current = Math.floor(now / MINUTE_MS);
  const slots = Array.from({ length: span }, (_, offset) => current - offset);
  const state = memory();
  let backend: HealthBackend = "memory";
  let hashes: Record<string, string | number>[] | null = null;
  const cooling = cooldownEnds(ids, now);
  const redis = redisUrl() ? await sharedRedis() : null;
  if (redis) {
    try {
      hashes = await withRedisTimeout(Promise.all(slots.map((slot) => redis.hgetall(minuteKey(slot)))));
      backend = "redis";
    } catch (err) {
      logger.warn("provider_health.redis_fallback", { err: errText(err) });
      hashes = null;
    }
  }
  const counts = foldHealth(
    hashes ?? slots.map((slot) => Object.fromEntries(state.minutes.get(slot) ?? [])),
  );
  const states = new Map<string, DeploymentHealthState>();
  const ends = await cooling;
  for (const id of ids) {
    states.set(id, { ...(counts.get(id) ?? emptyCounts()), cooldownUntil: ends.get(id) ?? null });
  }
  return { backend, states };
}

function adaptiveMemory(): Map<string, AdaptiveLimit> {
  globalForHealth.__llmhubAdaptiveLimits ??= new Map();
  return globalForHealth.__llmhubAdaptiveLimits;
}

function adaptiveKey(id: string): string {
  return `${KEY_PREFIX}:concurrency:${id}`;
}

function localAdaptive(id: string, now: number): AdaptiveLimit | null {
  const entry = adaptiveMemory().get(id);
  if (!entry) return null;
  if (entry.until > now) return entry;
  adaptiveMemory().delete(id);
  return null;
}

async function shareAdaptive(id: string, limit: number | null, ttlMs = ADAPTIVE_LIMIT_TTL_MS): Promise<void> {
  const redis = await sharedRedis();
  if (!redis) return;
  try {
    if (limit === null) await withRedisTimeout(redis.del(adaptiveKey(id)));
    else await withRedisTimeout(redis.set(adaptiveKey(id), String(limit), "PX", Math.max(1, Math.ceil(ttlMs))));
  } catch (err) {
    logger.warn("provider_health.redis_fallback", { err: errText(err) });
  }
}

export function nextDecreasedLimit(current: number): number {
  return Math.max(ADAPTIVE_MIN_LIMIT, Math.floor(current * ADAPTIVE_DECREASE));
}

export function nextIncreasedLimit(current: number): number {
  return current + 1 / Math.max(ADAPTIVE_MIN_LIMIT, current);
}

export function recordConcurrencyLimited(id: string, configured: number, now = Date.now()): number {
  if (!(configured > 0)) return configured;
  const current = Math.min(configured, localAdaptive(id, now)?.limit ?? configured);
  const limit = nextDecreasedLimit(current);
  adaptiveMemory().set(id, { limit, until: now + ADAPTIVE_LIMIT_TTL_MS });
  if (redisUrl()) void shareAdaptive(id, limit);
  return limit;
}

export function recordConcurrencySuccess(id: string, configured: number, now = Date.now()): void {
  const entry = localAdaptive(id, now);
  if (!entry) return;
  const limit = nextIncreasedLimit(entry.limit);
  if (limit >= configured) {
    adaptiveMemory().delete(id);
    if (redisUrl()) void shareAdaptive(id, null);
    return;
  }
  adaptiveMemory().set(id, { limit, until: entry.until });
  if (redisUrl() && Math.floor(limit) !== Math.floor(entry.limit)) void shareAdaptive(id, Math.floor(limit), entry.until - now);
}

export async function adaptiveLimits(ids: string[], now = Date.now()): Promise<Map<string, number>> {
  const limits = new Map<string, number>();
  for (const id of ids) {
    const entry = localAdaptive(id, now);
    if (entry) limits.set(id, Math.floor(entry.limit));
  }
  if (!ids.length || !redisUrl()) return limits;
  const redis = await sharedRedis();
  if (!redis) return limits;
  try {
    const shared = await withRedisTimeout(redis.mget(ids.map(adaptiveKey)));
    shared.forEach((value, index) => {
      const limit = Math.floor(Number(value));
      if (value === null || !(limit >= ADAPTIVE_MIN_LIMIT)) return;
      const id = ids[index]!;
      limits.set(id, Math.min(limits.get(id) ?? limit, limit));
    });
  } catch (err) {
    logger.warn("provider_health.redis_fallback", { err: errText(err) });
  }
  return limits;
}

export function resetProviderHealthMemory(): void {
  adaptiveMemory().clear();
  const state = memory();
  state.failCount.clear();
  state.cooldownUntil.clear();
  localDetails().clear();
  rejectedUntil().clear();
  state.minutes.clear();
}
