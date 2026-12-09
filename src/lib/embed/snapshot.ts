import "server-only";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { accessKey, effectivePermissions, hasPerm, PERMISSIONS, permissions as allPermissions } from "@/lib/auth/permissions";
import { companyOf, spendScope } from "@/lib/auth/scope";
import { failingProviders } from "@/lib/console/overview-view";
import { metricAllowed, targetRequired } from "@/lib/embed/catalog";
import { periodWindow, seriesValues, type UsageDay } from "@/lib/embed/periods";
import { periodElapsed } from "@/lib/gateway/billing/period";
import { loadProviderHealth } from "@/lib/gateway/routing/health-report";
import { readLimitSnapshot } from "@/lib/gateway/upstreams/limit-store";
import { reportsLimits } from "@/lib/gateway/upstreams/provider-kinds";
import { keyState } from "@/lib/keys/pause";
import { keyHolds, listKeys } from "@/lib/keys/view";
import { activeBoosts, budgetView, HOLDER_FIELDS } from "@/lib/tenancy/budgets";
import { money } from "@/lib/utils/money";
import type { AuthenticatedSession } from "@/types/auth";
import type { ScopeKind } from "@/types/console";
import type { EmbedConfig, EmbedReading, EmbedSnapshot } from "@/types/embed";

const HEALTH_MINUTES = 15;
const VALUE_TTL_MS = 30_000;
const MAX_CACHED = 2_000;

export type MetricQuery = Pick<EmbedConfig, "metric" | "period" | "target">;

export type EmbedSubject = MetricQuery & {
  id: string;
  orgId: string | null;
  createdById: string | null;
  updatedAt: Date;
};

type CachedReading = { expires: number; reading: Promise<EmbedReading | null> };

const readings = new Map<string, CachedReading>();

export function clearEmbedCache(): void {
  readings.clear();
}

export async function widgetActor(subject: Pick<EmbedSubject, "orgId" | "createdById">): Promise<AuthenticatedSession | null> {
  if (!subject.createdById) return null;
  const row = await db.orm.public.User.where({ id: subject.createdById })
    .include("role", (role) => role.select("id", "templateKey", "name", "permissions"))
    .first();
  if (!row || row.blocked || row.credentialsSuspendedAt) return null;
  const { role, ...user } = row;
  if (!user.isOwner && (user.orgId ?? null) !== subject.orgId) return null;
  return {
    error: false,
    sessionId: "",
    user,
    isOwner: user.isOwner,
    workspaceOrgId: user.isOwner ? subject.orgId : null,
    role: role ? { id: role.id, templateKey: role.templateKey, name: role.name } : null,
    permissions: user.isOwner
      ? [...allPermissions]
      : effectivePermissions({ isOwner: false, rolePermissions: role?.permissions ?? [], orgId: user.orgId }),
    secondFactor: "EMBED_WIDGET",
    ipAddress: null,
    userAgent: null,
  };
}

function scopeOf(session: AuthenticatedSession): ScopeKind {
  return companyOf(session) ? "company" : "platform";
}

export function actorMayRead(session: AuthenticatedSession, config: Pick<EmbedConfig, "metric" | "target">): boolean {
  const scope = scopeOf(session);
  if (!metricAllowed(config.metric, session.permissions, scope)) return false;
  return !targetRequired(config.metric, scope) || Boolean(config.target);
}

async function usageDays(session: AuthenticatedSession, from: string, to: string): Promise<UsageDay[]> {
  const scope = spendScope(session);
  const rows = await db.orm.public.UsageDaily.where({ orgId: scope.orgId, userId: scope.userId })
    .where((row, { fns }) => fns.and(row.day.gte(from), row.day.lte(to)))
    .groupBy("day")
    .aggregate((aggregate) => ({
      requests: aggregate.sum("requests"),
      errors: aggregate.sum("errors"),
      cost: aggregate.sum("cost"),
      promptTokens: aggregate.sum("promptTokens"),
      completionTokens: aggregate.sum("completionTokens"),
    }));
  return rows.map((row) => ({
    day: row.day,
    requests: Number(row.requests ?? 0),
    errors: Number(row.errors ?? 0),
    cost: money(row.cost),
    tokens: Number(row.promptTokens ?? 0) + Number(row.completionTokens ?? 0),
  }));
}

async function usageReading(session: AuthenticatedSession, config: MetricQuery, now: Date): Promise<EmbedReading> {
  const window = periodWindow(config.period, now);
  const days = await usageDays(session, window.seriesFrom, window.to);
  return seriesValues(config.metric, days, window);
}

async function keysReading(session: AuthenticatedSession, now: Date): Promise<EmbedReading> {
  const rows = await listKeys(session);
  const held = await keyHolds(rows, now);
  const active = rows.filter(
    (key) =>
      keyState({ blocked: key.blocked, paused: key.paused, pausedUntil: key.paused_until }, now, held[key.token_id]) ===
      "active",
  ).length;
  return { value: active, total: rows.length, ratio: rows.length ? active / rows.length : null };
}

async function budgetReading(session: AuthenticatedSession, config: MetricQuery, now: Date): Promise<EmbedReading | null> {
  const orgId = companyOf(session) ?? config.target;
  if (!orgId) return null;
  const row = await db.orm.public.Organization.where({ id: orgId })
    .select(...HOLDER_FIELDS)
    .first();
  if (!row) return null;
  const budget = budgetView(row, await activeBoosts("org", row.id, now), now);
  const spend = periodElapsed(row.budgetDuration, row.spendResetAt, now, row.createdAt) ? 0 : budget.spend;
  const cap = budget.maxBudget > 0 ? budget.maxBudget + budget.boost : 0;
  if (cap <= 0) return { value: spend, total: 0, ratio: null, resetsAt: budget.resetsAt };
  return {
    value: Math.max(0, cap - spend),
    total: cap,
    ratio: Math.min(1, spend / cap),
    resetsAt: budget.resetsAt,
  };
}

async function accountReading(config: MetricQuery, now: Date): Promise<EmbedReading | null> {
  if (!config.target) return null;
  const provider = await db.orm.public.ProviderConnection.where({ id: config.target }).select("id", "kind").first();
  if (!provider || !reportsLimits(provider.kind)) return null;
  const snapshot = await readLimitSnapshot(provider.id, now.getTime());
  const windows = snapshot?.limits?.windows ?? [];
  if (!windows.length) return null;
  const headline = windows.reduce((best, window) =>
    window.usedPercent > best.usedPercent ||
    (window.usedPercent === best.usedPercent && (window.resetsAt ?? "") < (best.resetsAt ?? ""))
      ? window
      : best,
  );
  const ratio = Math.min(1, Math.max(0, headline.usedPercent / 100));
  return { value: ratio, ratio, resetsAt: headline.resetsAt };
}

async function providersReading(session: AuthenticatedSession, now: Date): Promise<EmbedReading> {
  const [total, health] = await Promise.all([
    db.orm.public.ProviderConnection.aggregate((aggregate) => ({ providers: aggregate.count() })).then((row) => row.providers),
    runAsPrincipal(session, () => loadProviderHealth(HEALTH_MINUTES)),
  ]);
  const online = Math.max(0, total - failingProviders(health.deployments, now.getTime()).length);
  return { value: online, total, ratio: total ? online / total : null };
}

export async function readMetric(session: AuthenticatedSession, config: MetricQuery, now = new Date()): Promise<EmbedReading | null> {
  if (!actorMayRead(session, config)) return null;
  switch (config.metric) {
    case "spend":
    case "requests":
    case "tokens":
    case "error_rate":
      return usageReading(session, config, now);
    case "active_keys":
      return keysReading(session, now);
    case "company_budget":
      return budgetReading(session, config, now);
    case "subscription_usage":
      return accountReading(config, now);
    case "providers_online":
      return providersReading(session, now);
  }
}

function cacheKey(subject: EmbedSubject, session: AuthenticatedSession): string {
  const access = accessKey({ isOwner: session.isOwner, orgId: companyOf(session), permissions: session.permissions });
  const seesAll = hasPerm(session.permissions, PERMISSIONS.SPEND_READ_ALL) ? "all" : "own";
  return [subject.id, subject.updatedAt.getTime(), subject.createdById, access, seesAll].join("|");
}

function remember(key: string, reading: Promise<EmbedReading | null>, now: number): void {
  if (readings.size >= MAX_CACHED) {
    for (const [known, entry] of readings) if (entry.expires <= now) readings.delete(known);
  }
  while (readings.size >= MAX_CACHED) {
    const oldest = readings.keys().next().value;
    if (oldest === undefined) break;
    readings.delete(oldest);
  }
  readings.set(key, { expires: now + VALUE_TTL_MS, reading });
}

export async function embedSnapshot(subject: EmbedSubject, now = Date.now()): Promise<EmbedSnapshot> {
  const session = await widgetActor(subject);
  if (!session || !actorMayRead(session, subject)) return { state: "unavailable", at: now };
  const key = cacheKey(subject, session);
  const cached = readings.get(key);
  let pending = cached && cached.expires > now ? cached.reading : null;
  if (!pending) {
    pending = readMetric(session, subject, new Date(now));
    remember(key, pending, now);
    pending.catch(() => readings.delete(key));
  }
  const reading = await pending;
  return reading ? { state: "ok", at: now, reading } : { state: "unavailable", at: now };
}
