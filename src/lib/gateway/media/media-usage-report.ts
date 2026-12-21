import "server-only";
import db from "@/lib/db/prisma";
import { requirePermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { companyOf, spendScope } from "@/lib/auth/scope";
import { escapeLike } from "@/lib/db/like";
import { API_PREFIX, gatewayPath } from "@/lib/gateway/api-paths";
import { applyMarkup } from "@/lib/gateway/billing/markup-policy";
import { asRecord } from "@/lib/gateway/core";
import { CLIENT_CLOSED_STATUS } from "@/lib/gateway/errors";
import { MEDIA_ROUTES, mediaRouteOf } from "@/lib/gateway/media/media-routes";
import { requestLogLabels } from "@/lib/gateway/request-logs/request-log-detail";
import { parseLogFilters } from "@/lib/gateway/request-logs/request-log-query";
import { allOf, outsideConnect, requestLogWhere, type RowFilter } from "@/lib/gateway/request-logs/request-log-where";
import { money } from "@/lib/utils/money";
import type { MediaCapture, MediaChargeLine, MediaModality, MediaOperation, MediaPriceSource, MediaRoute } from "@/types/media";
import type { AuthenticatedSession } from "@/types/auth";

export const MEDIA_USAGE_DAYS = [1, 7, 14, 30, 90] as const;
export const MEDIA_MODALITIES = ["image", "audio", "video"] as const satisfies readonly MediaModality[];
export const MAX_USAGE_MODELS = 50;
const DAY_MS = 86_400_000;
const PARALLEL_DAYS = 6;
const COST_DIGITS = 1e10;
const SOURCES = new Set<MediaPriceSource>(["operator", "reference", "upstream", "tokens", "none"]);

export type MediaUsageDays = (typeof MEDIA_USAGE_DAYS)[number];

export type MediaUsageCounts = { requests: number; errors: number; cost: number };

export type MediaUsageReport = {
  days: MediaUsageDays;
  from: string;
  to: string;
  currency: "USD";
  totals: MediaUsageCounts;
  byModality: (MediaUsageCounts & { modality: MediaModality })[];
  byOperation: (MediaUsageCounts & { operation: MediaOperation; modality: MediaModality })[];
  byModel: (MediaUsageCounts & { model: string; modality: MediaModality })[];
  daily: (MediaUsageCounts & { day: string })[];
};

export type MediaRequestPricing = {
  source: MediaPriceSource;
  estimated: boolean;
  currency: "USD";
  purchase: number | null;
  listed: number | null;
  markupPercent: number | null;
  lines: MediaChargeLine[];
};

export type MediaRequestItem = {
  id: string;
  createdAt: string;
  endpoint: string;
  modality: MediaModality | null;
  operation: MediaOperation | null;
  model: string;
  requestedModel: string;
  provider: string;
  status: number;
  outcome: string;
  latencyMs: number;
  stream: boolean;
  keyId: string;
  keyLabel: string;
  userLabel: string;
  cost: number;
  pricing: MediaRequestPricing | null;
};

export type MediaRequestPage = { page: number; pageSize: number; hasMore: boolean; items: MediaRequestItem[] };

type DayBucket = { day: string; gte: Date; lt: Date };

function rounded(value: number): number {
  return Math.round(value * COST_DIGITS) / COST_DIGITS;
}

function zero(): MediaUsageCounts {
  return { requests: 0, errors: 0, cost: 0 };
}

function add(into: MediaUsageCounts, requests: number, errors: number, cost: number): void {
  into.requests += requests;
  into.errors += errors;
  into.cost += cost;
}

function settled<T extends MediaUsageCounts>(entry: T): T {
  return { ...entry, cost: rounded(entry.cost) };
}

export function failedStatus(status: number): boolean {
  return status >= 400 && status !== CLIENT_CLOSED_STATUS;
}

function storedPatterns(route: MediaRoute): { exact: string[]; like: string[] } {
  const stored = [`${API_PREFIX}${route.path}`, route.path];
  if (!route.path.includes("{")) return { exact: stored, like: [] };
  return {
    exact: [],
    like: stored.map((path) =>
      path
        .split(/\{[^}]+\}/)
        .map(escapeLike)
        .join("%"),
    ),
  };
}

export function mediaRoutesOf(modality?: MediaModality): MediaRoute[] {
  return MEDIA_ROUTES.filter((route) => !modality || route.modality === modality);
}

export function mediaEndpointFilter(routes: readonly MediaRoute[]): RowFilter<"RequestLog"> {
  const patterns = routes.map(storedPatterns);
  const exact = [...new Set(patterns.flatMap((pattern) => pattern.exact))];
  const like = [...new Set(patterns.flatMap((pattern) => pattern.like))];
  return (log, { fns }) => fns.or(...(exact.length ? [log.endpoint.in(exact)] : []), ...like.map((pattern) => log.endpoint.like(pattern)));
}

function mediaLogWhere(routes: readonly MediaRoute[], scope: ReturnType<typeof spendScope>, model = ""): RowFilter<"RequestLog"> {
  return allOf(requestLogWhere(parseLogFilters({ model }), scope), outsideConnect, mediaEndpointFilter(routes));
}

function utcDay(time: number): number {
  return Math.floor(time / DAY_MS) * DAY_MS;
}

export function dayBuckets(from: Date, to: Date): DayBucket[] {
  const end = to.getTime() + 1;
  const buckets: DayBucket[] = [];
  for (let start = utcDay(from.getTime()); start < end; start += DAY_MS) {
    buckets.push({
      day: new Date(start).toISOString().slice(0, 10),
      gte: new Date(Math.max(start, from.getTime())),
      lt: new Date(Math.min(start + DAY_MS, end)),
    });
  }
  return buckets;
}

async function inBatches<T, R>(items: readonly T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let index = 0; index < items.length; index += size) {
    results.push(...(await Promise.all(items.slice(index, index + size).map(run))));
  }
  return results;
}

function dayGroups(where: RowFilter<"RequestLog">, bucket: DayBucket) {
  return db.orm.public.RequestLog.where(where)
    .where((log, { fns }) => fns.and(log.createdAt.gte(bucket.gte), log.createdAt.lt(bucket.lt)))
    .groupBy("endpoint", "model", "status")
    .aggregate((aggregate) => ({ requests: aggregate.count(), cost: aggregate.sum("cost") }));
}

export function emptyUsage(days: MediaUsageDays, from: Date, to: Date): MediaUsageReport {
  return {
    days,
    from: from.toISOString(),
    to: to.toISOString(),
    currency: "USD",
    totals: zero(),
    byModality: MEDIA_MODALITIES.map((modality) => ({ modality, ...zero() })),
    byOperation: [],
    byModel: [],
    daily: dayBuckets(from, to).map(({ day }) => ({ day, ...zero() })),
  };
}

export async function mediaUsageReport(days: MediaUsageDays, now = Date.now()): Promise<MediaUsageReport> {
  const session = await requirePermission(PERMISSIONS.SPEND_READ);
  const to = new Date(now);
  const from = new Date(now - days * DAY_MS);
  const report = emptyUsage(days, from, to);
  const routes = mediaRoutesOf();
  if (!routes.length) return report;
  const where = mediaLogWhere(routes, spendScope(session));
  const buckets = dayBuckets(from, to);
  const perDay = await inBatches(buckets, PARALLEL_DAYS, (bucket) => dayGroups(where, bucket));
  const modalities = new Map(report.byModality.map((entry) => [entry.modality, entry]));
  const operations = new Map<MediaOperation, MediaUsageCounts & { operation: MediaOperation; modality: MediaModality }>();
  const models = new Map<string, MediaUsageCounts & { model: string; modality: MediaModality }>();
  perDay.forEach((groups, index) => {
    const daily = report.daily[index]!;
    for (const group of groups) {
      const route = mediaRouteOf(group.endpoint);
      if (!route) continue;
      const errors = failedStatus(group.status) ? group.requests : 0;
      const cost = money(group.cost);
      add(report.totals, group.requests, errors, cost);
      add(daily, group.requests, errors, cost);
      add(modalities.get(route.modality)!, group.requests, errors, cost);
      const operation = operations.get(route.operation) ?? { operation: route.operation, modality: route.modality, ...zero() };
      add(operation, group.requests, errors, cost);
      operations.set(route.operation, operation);
      const model = models.get(group.model) ?? { model: group.model, modality: route.modality, ...zero() };
      add(model, group.requests, errors, cost);
      models.set(group.model, model);
    }
  });
  const order = MEDIA_ROUTES.map((route) => route.operation);
  return {
    ...report,
    totals: settled(report.totals),
    byModality: report.byModality.map(settled),
    byOperation: [...operations.values()].sort((a, b) => order.indexOf(a.operation) - order.indexOf(b.operation)).map(settled),
    byModel: [...models.values()]
      .map(settled)
      .sort((a, b) => b.cost - a.cost || b.requests - a.requests || a.model.localeCompare(b.model))
      .slice(0, MAX_USAGE_MODELS),
    daily: report.daily.map(settled),
  };
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function chargeLines(value: unknown): MediaChargeLine[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    const line = asRecord(raw);
    if (!line || typeof line.unit !== "string") return [];
    const match = asRecord(line.match);
    return [
      {
        unit: line.unit as MediaChargeLine["unit"],
        quantity: finite(line.quantity),
        price: finite(line.price),
        cost: finite(line.cost),
        ...(match ? { match: match as MediaChargeLine["match"] } : {}),
      },
    ];
  });
}

export function seesPricingInternals(session: AuthenticatedSession): boolean {
  return hasPerm(session.permissions, PERMISSIONS.PRICING_READ) && !companyOf(session);
}

function chargedLine(line: MediaChargeLine, percent: number): MediaChargeLine {
  return { ...line, price: rounded(applyMarkup(line.price, percent)), cost: rounded(applyMarkup(line.cost, percent)) };
}

export function requestPricing(media: unknown, internals: boolean): MediaRequestPricing | null {
  const capture = asRecord(media) as Partial<MediaCapture> | null;
  if (!capture || typeof capture.source !== "string" || !SOURCES.has(capture.source)) return null;
  const markupPercent = finite(capture.markupPercent);
  const lines = chargeLines(capture.lines);
  return {
    source: capture.source,
    estimated: capture.estimated === true,
    currency: "USD",
    purchase: internals ? finite(capture.purchase) : null,
    listed: internals ? finite(capture.listed) : null,
    markupPercent: internals ? markupPercent : null,
    lines: internals ? lines : lines.map((line) => chargedLine(line, markupPercent)),
  };
}

export async function mediaRequestPage(input: {
  modality?: MediaModality;
  model?: string;
  page: number;
  pageSize: number;
}): Promise<MediaRequestPage> {
  const session = await requirePermission(PERMISSIONS.SPEND_READ);
  const routes = mediaRoutesOf(input.modality);
  const empty = { page: input.page, pageSize: input.pageSize, hasMore: false, items: [] };
  if (!routes.length) return empty;
  const rows = await db.orm.public.RequestLog.select(
    "id",
    "createdAt",
    "endpoint",
    "model",
    "requestedModel",
    "provider",
    "status",
    "outcome",
    "latencyMs",
    "stream",
    "keyId",
    "userId",
    "memberId",
    "cost",
    "media",
  )
    .where(mediaLogWhere(routes, spendScope(session), input.model ?? ""))
    .orderBy([(log) => log.createdAt.desc(), (log) => log.id.desc()])
    .offset((input.page - 1) * input.pageSize)
    .limit(input.pageSize + 1)
    .all();
  const page = rows.slice(0, input.pageSize);
  const names = await requestLogLabels(page);
  const internals = seesPricingInternals(session);
  return {
    ...empty,
    hasMore: rows.length > input.pageSize,
    items: page.map((row) => {
      const route = mediaRouteOf(row.endpoint);
      return {
        id: row.id,
        createdAt: row.createdAt.toISOString(),
        endpoint: gatewayPath(row.endpoint),
        modality: route?.modality ?? null,
        operation: route?.operation ?? null,
        model: row.model,
        requestedModel: row.requestedModel,
        provider: row.provider,
        status: row.status,
        outcome: row.outcome,
        latencyMs: row.latencyMs,
        stream: row.stream,
        keyId: row.keyId,
        keyLabel: names.keys.get(row.keyId) ?? "",
        userLabel: names.users.get(row.userId) ?? "",
        cost: money(row.cost),
        pricing: requestPricing(row.media, internals),
      };
    }),
  };
}
