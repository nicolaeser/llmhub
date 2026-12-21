import "server-only";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { connectStatsPeriod, connectStatsSide, type ConnectStatsFailures, type ConnectStatsPeriod } from "@/lib/connect/stats-shape";
import db from "@/lib/db/prisma";
import { dates } from "@/lib/db/sql";
import { getEnterprise } from "@/lib/settings/enterprise";
import { DEFAULT_LOG_RETENTION_DAYS } from "@/lib/settings/retention-defaults";
import { within } from "@/lib/usage/bounds";
import { money } from "@/lib/utils/money";
import { connectStatsSchema } from "@/schemas/connect";
import type { ConnectStats, ConnectStatsInput, ConnectStatsSide } from "@/types/connect";

const DAY_MS = 86_400_000;
const NO_FAILURES: ConnectStatsFailures = { errors: 0, rateLimited: 0 };
const UNATTRIBUTED_FAILURES: ConnectStatsFailures = { errors: null, rateLimited: null };

async function shareStats(period: ConnectStatsPeriod): Promise<ConnectStatsSide> {
  const shares = await db.orm.public.ConnectShare.select("id", "keyId").all();
  if (!shares.length) return connectStatsSide(period, NO_FAILURES);
  const shareIds = new Map(shares.map((share) => [share.keyId, share.id]));
  const usage = db.orm.public.UsageDaily.where((row, { fns }) =>
    fns.and(row.keyId.in([...shareIds.keys()]), ...within(row.day, { gte: period.from, lte: period.to })),
  );
  const [days, models] = await Promise.all([
    usage.groupBy("day", "keyId").aggregate((aggregate) => ({
      requests: aggregate.sum("requests"),
      errors: aggregate.sum("errors"),
      rateLimited: aggregate.sum("rateLimited"),
      latencyMs: aggregate.sum("latencyMs"),
      promptTokens: aggregate.sum("promptTokens"),
      completionTokens: aggregate.sum("completionTokens"),
      cacheReadTokens: aggregate.sum("cacheReadTokens"),
      cost: aggregate.sum("cost"),
    })),
    usage.groupBy("model").aggregate((aggregate) => ({
      requests: aggregate.sum("requests"),
      promptTokens: aggregate.sum("promptTokens"),
      completionTokens: aggregate.sum("completionTokens"),
      cost: aggregate.sum("cost"),
    })),
  ]);
  return connectStatsSide(
    period,
    {
      errors: days.reduce((sum, row) => sum + (row.errors ?? 0), 0),
      rateLimited: days.reduce((sum, row) => sum + (row.rateLimited ?? 0), 0),
    },
    [...shareIds.values()],
    days.map((row) => ({
      day: row.day,
      connectionId: shareIds.get(row.keyId)!,
      requests: row.requests ?? 0,
      latencyMs: row.latencyMs ?? 0,
      promptTokens: row.promptTokens ?? 0,
      completionTokens: row.completionTokens ?? 0,
      cacheReadTokens: row.cacheReadTokens ?? 0,
      cost: money(row.cost),
    })),
    models.map((row) => ({
      id: row.model,
      requests: row.requests ?? 0,
      tokens: (row.promptTokens ?? 0) + (row.completionTokens ?? 0),
      cost: money(row.cost),
    })),
  );
}

function linkUsage(providerIds: string[], since: Date, until: Date) {
  return db.query(
    db.sql.public.RequestLog.select("providerId", "model")
      .select("day", (log, fns) => dates.utcDay(fns, log.createdAt))
      .select("requests", (_log, fns) => fns.count())
      .select("latencyMs", (log, fns) => fns.sum(log.latencyMs))
      .select("promptTokens", (log, fns) => fns.sum(log.promptTokens))
      .select("completionTokens", (log, fns) => fns.sum(log.completionTokens))
      .select("cacheReadTokens", (log, fns) => fns.sum(log.cacheReadTokens))
      .select("cost", (log, fns) => fns.sum(log.cost))
      .where((log, fns) => fns.and(fns.in(log.providerId, providerIds), fns.gte(log.createdAt, since), fns.lt(log.createdAt, until)))
      .groupBy("day", "providerId", "model")
      .build(),
  );
}

async function linkStats(period: ConnectStatsPeriod): Promise<ConnectStatsSide> {
  const links = await db.orm.public.ConnectLink.select("id")
    .include("accounts", (accounts) => accounts.select("providerId"))
    .all();
  const ids = links.map((link) => link.id);
  const linkIds = new Map(links.flatMap((link) => link.accounts.map((account) => [account.providerId, link.id] as const)));
  if (!linkIds.size) return connectStatsSide(period, UNATTRIBUTED_FAILURES, ids);
  const providerIds = [...linkIds.keys()];
  const since = new Date(period.from);
  const until = new Date(Date.parse(period.to) + DAY_MS);
  const usage = await linkUsage(providerIds, since, until);
  return connectStatsSide(
    period,
    UNATTRIBUTED_FAILURES,
    ids,
    usage.map((row) => ({
      day: row.day,
      connectionId: linkIds.get(row.providerId)!,
      requests: row.requests,
      latencyMs: row.latencyMs ?? 0,
      promptTokens: row.promptTokens ?? 0,
      completionTokens: row.completionTokens ?? 0,
      cacheReadTokens: row.cacheReadTokens ?? 0,
      cost: money(row.cost),
    })),
    usage.map((row) => ({
      id: row.model,
      requests: row.requests,
      tokens: (row.promptTokens ?? 0) + (row.completionTokens ?? 0),
      cost: money(row.cost),
    })),
  );
}

export async function loadConnectStats(raw: Partial<ConnectStatsInput> = {}): Promise<ConnectStats> {
  await requirePlatformPermission(PERMISSIONS.PROVIDERS_READ);
  const parsed = connectStatsSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const { days: range } = parsed.data;
  const enterprise = await getEnterprise();
  const now = new Date();
  const [shares, links] = await Promise.all([
    shareStats(connectStatsPeriod(range, enterprise.usage_retention_days ?? 0, now)),
    linkStats(connectStatsPeriod(range, enterprise.log_retention_days ?? DEFAULT_LOG_RETENTION_DAYS, now)),
  ]);
  return { range, shares, links };
}
