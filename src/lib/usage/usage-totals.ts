import "server-only";

import db from "@/lib/db/prisma";
import { arrays } from "@/lib/db/sql";
import { type Bounds, utcDay, within } from "@/lib/usage/bounds";
import { percentileIndex } from "@/lib/usage/usage-stats";
import { money } from "@/lib/utils/money";
import type { Row } from "@/lib/db/types";
import type { ResponseCacheStats } from "@/types/cache";
import type { UsageSlice } from "@/types/usage";
import type { MarginTotals } from "@/types/pricing";
import type { SpendScope } from "@/types/structure";

export function usageWindowStart(days: number, now = new Date()): string {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return utcDay(new Date(today - (days - 1) * 86400000));
}

const LABEL_OPTION_LIMIT = 500;

export type UsageMatch = Partial<Record<"keyId" | "teamId" | "orgId" | "projectId" | "memberId" | "userId" | "model", string>>;
export type UsageFilter = { match: UsageMatch[]; day: Bounds<string> };
export type UsageLabelFilter = UsageFilter & { label?: string; value?: string };
export type RequestLogFilter = { match: UsageMatch[]; createdAt: Bounds<Date>; label?: string; excludeStatus?: number };

type SliceColumns = Pick<
  Row<"UsageDaily">,
  | "day"
  | "keyId"
  | "teamId"
  | "orgId"
  | "projectId"
  | "memberId"
  | "userId"
  | "model"
  | "requests"
  | "errors"
  | "rateLimited"
  | "latencyMs"
  | "promptTokens"
  | "completionTokens"
  | "cacheReadTokens"
  | "cacheWriteTokens"
  | "cost"
  | "cacheSavings"
  | "purchaseCost"
>;

type MatchField<C> = { eq(value: string): C };

function matching<C>(row: Record<keyof UsageMatch, MatchField<C>>, match: UsageMatch[]): C[] {
  return match.flatMap((entry) =>
    (Object.entries(entry) as [keyof UsageMatch, string | undefined][]).flatMap(([field, value]) =>
      value === undefined ? [] : [row[field].eq(value)],
    ),
  );
}

function usageDaily(filter: UsageFilter) {
  return db.orm.public.UsageDaily.where((row, { fns }) => fns.and(...within(row.day, filter.day), ...matching(row, filter.match)));
}

function usageLabelDaily(filter: UsageLabelFilter) {
  return db.orm.public.UsageLabelDaily.where((row, { fns }) =>
    fns.and(
      ...within(row.day, filter.day),
      ...matching(row, filter.match),
      ...(filter.label === undefined ? [] : [row.label.eq(filter.label)]),
      ...(filter.value === undefined ? [] : [row.value.eq(filter.value)]),
    ),
  );
}

function requestLogs(filter: RequestLogFilter) {
  return db.orm.public.RequestLog.where((row, { fns }) =>
    fns.and(
      ...within(row.createdAt, filter.createdAt),
      ...matching(row, filter.match),
      ...(filter.excludeStatus === undefined ? [] : [row.status.neq(filter.excludeStatus)]),
      ...(filter.label === undefined ? [] : [arrays.has(fns, row.labels, filter.label)]),
    ),
  );
}

export async function usageSlices(where: UsageFilter, options: { purchase?: boolean } = {}): Promise<UsageSlice[]> {
  const rows = await usageDaily(where).all();
  return rows.map((row) => sliceOf(row, options));
}

export async function usageLabelSlices(where: UsageLabelFilter, options: { purchase?: boolean } = {}): Promise<UsageSlice[]> {
  const rows = await usageLabelDaily(where).all();
  return rows.map((row) => ({ ...sliceOf(row, options), label: row.value }));
}

export async function usageLabelGroups(where: UsageLabelFilter, options: { purchase?: boolean } = {}): Promise<Map<string, UsageSlice[]>> {
  const rows = await usageLabelDaily(where)
    .orderBy((row) => row.label.asc())
    .all();
  const groups = new Map<string, UsageSlice[]>();
  for (const row of rows) {
    groups.set(row.label, [...(groups.get(row.label) ?? []), { ...sliceOf(row, options), label: row.value }]);
  }
  return groups;
}

export async function usageLabelKeys(where: UsageLabelFilter): Promise<string[]> {
  const rows = await usageLabelDaily(where)
    .groupBy("label")
    .orderBy((row) => row.label.asc())
    .limit(LABEL_OPTION_LIMIT)
    .aggregate((aggregate) => ({ rows: aggregate.count() }));
  return rows.map((row) => row.label);
}

export async function usageLabelValues(where: UsageLabelFilter): Promise<string[]> {
  const rows = await usageLabelDaily(where)
    .groupBy("value")
    .orderBy((row) => row.value.asc())
    .limit(LABEL_OPTION_LIMIT)
    .aggregate((aggregate) => ({ rows: aggregate.count() }));
  return rows.map((row) => row.value);
}

function sliceOf(row: SliceColumns, options: { purchase?: boolean }): UsageSlice {
  return {
    day: row.day,
    keyId: row.keyId,
    teamId: row.teamId,
    orgId: row.orgId,
    projectId: row.projectId,
    memberId: row.memberId,
    userId: row.userId,
    model: row.model,
    requests: row.requests,
    errors: row.errors,
    rateLimited: row.rateLimited,
    latencyMs: Number(row.latencyMs),
    promptTokens: Number(row.promptTokens),
    completionTokens: Number(row.completionTokens),
    cacheReadTokens: Number(row.cacheReadTokens),
    cacheWriteTokens: Number(row.cacheWriteTokens),
    cost: money(row.cost),
    cacheSavings: money(row.cacheSavings),
    ...(options.purchase ? { purchaseCost: money(row.purchaseCost) } : {}),
  };
}

export async function marginTotals(days: number): Promise<MarginTotals> {
  const totals = await usageDaily({ match: [], day: { gte: usageWindowStart(days) } }).aggregate((aggregate) => ({
    cost: aggregate.sum("cost"),
    purchaseCost: aggregate.sum("purchaseCost"),
  }));
  return { purchase: money(totals.purchaseCost), sale: money(totals.cost) };
}

export async function usageTotals(days: number, scope: SpendScope = {}) {
  const totals = await usageDaily({ match: [scope], day: { gte: usageWindowStart(days) } }).aggregate((aggregate) => ({
    cost: aggregate.sum("cost"),
    requests: aggregate.sum("requests"),
    errors: aggregate.sum("errors"),
  }));
  return {
    spend7d: money(totals.cost),
    requests7d: totals.requests ?? 0,
    errors7d: totals.errors ?? 0,
  };
}

export async function dailyUsageTotals(scope: SpendScope, from: string, to: string) {
  const rows = await usageDaily({ match: [scope], day: { gte: from, lte: to } })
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

export async function usageNames(rows: UsageSlice[]): Promise<Record<string, string>> {
  const ids = (pick: (row: UsageSlice) => string) => [...new Set(rows.map(pick).filter(Boolean))];
  const orgIds = ids((row) => row.orgId);
  const teamIds = ids((row) => row.teamId);
  const projectIds = ids((row) => row.projectId);
  const memberIds = ids((row) => row.memberId);
  const keyIds = ids((row) => row.keyId);
  const userIds = ids((row) => row.userId);
  const [orgs, teams, projects, members, keys, users] = await Promise.all([
    orgIds.length
      ? db.orm.public.Organization.where((row) => row.id.in(orgIds))
          .select("id", "alias")
          .all()
      : [],
    teamIds.length
      ? db.orm.public.Team.where((row) => row.id.in(teamIds))
          .select("id", "alias")
          .all()
      : [],
    projectIds.length
      ? db.orm.public.Project.where((row) => row.id.in(projectIds))
          .select("id", "alias")
          .all()
      : [],
    memberIds.length
      ? db.orm.public.Member.where((row) => row.id.in(memberIds))
          .select("id", "name")
          .all()
      : [],
    keyIds.length
      ? db.orm.public.VirtualKey.where((row) => row.id.in(keyIds))
          .select("id", "keyAlias", "prefix")
          .all()
      : [],
    userIds.length
      ? db.orm.public.User.where((row) => row.id.in(userIds))
          .select("id", "username")
          .all()
      : [],
  ]);
  return Object.fromEntries([
    ...orgs.map((row) => [row.id, row.alias]),
    ...teams.map((row) => [row.id, row.alias]),
    ...projects.map((row) => [row.id, row.alias]),
    ...members.map((row) => [row.id, row.name]),
    ...keys.map((row) => [row.id, row.keyAlias || row.prefix]),
    ...users.map((row) => [row.id, row.username]),
  ]);
}

export async function requestLogCount(where: RequestLogFilter): Promise<number> {
  const counted = await requestLogs(where).aggregate((aggregate) => ({ rows: aggregate.count() }));
  return counted.rows;
}

export async function p95Latency(where: RequestLogFilter): Promise<number> {
  const logged = await requestLogCount(where);
  if (!logged) return 0;
  const row = await requestLogs(where)
    .orderBy((log) => log.latencyMs.asc())
    .offset(percentileIndex(logged, 95))
    .select("latencyMs")
    .first();
  return row?.latencyMs ?? 0;
}

export function responseCacheStats(
  days: number,
  sums: { hits: number; semanticHits: number; misses: number; savedTokens: number; savedCost: number; lookupCost: number },
): ResponseCacheStats {
  const lookups = sums.hits + sums.misses;
  return {
    days,
    ...sums,
    hitRate: lookups ? sums.hits / lookups : 0,
    netSaved: sums.savedCost - sums.lookupCost,
  };
}

export async function responseCacheTotals(days: number): Promise<ResponseCacheStats> {
  const totals = await usageDaily({ match: [], day: { gte: usageWindowStart(days) } }).aggregate((aggregate) => ({
    hits: aggregate.sum("responseCacheHits"),
    semanticHits: aggregate.sum("responseCacheSemanticHits"),
    misses: aggregate.sum("responseCacheMisses"),
    savedTokens: aggregate.sum("responseCacheSavedTokens"),
    savedCost: aggregate.sum("responseCacheSavedCost"),
    lookupCost: aggregate.sum("responseCacheLookupCost"),
  }));
  return responseCacheStats(days, {
    hits: totals.hits ?? 0,
    semanticHits: totals.semanticHits ?? 0,
    misses: totals.misses ?? 0,
    savedTokens: Number(totals.savedTokens ?? 0),
    savedCost: money(totals.savedCost),
    lookupCost: money(totals.lookupCost),
  });
}
