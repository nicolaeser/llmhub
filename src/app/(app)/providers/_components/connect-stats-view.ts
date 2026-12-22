import type {
  ConnectPage,
  ConnectStats,
  ConnectStatsDay,
  ConnectStatsRange,
  ConnectStatsSide,
  ConnectStatsSlice,
  ConnectStatsTotals,
  ConnectUsage,
} from "@/types/connect";
import type { Tone } from "@/types/console";

export const STATS_METRICS = ["requests", "tokens", "cost"] as const satisfies readonly (keyof ConnectUsage)[];

export type StatsMetric = (typeof STATS_METRICS)[number];

export const STATS_DIRECTIONS = ["links", "shares"] as const satisfies readonly (keyof ConnectStats)[];

export type StatsDirection = (typeof STATS_DIRECTIONS)[number];

export type StatsConnections = Pick<ConnectPage, StatsDirection>;

export type StatsRow = ConnectUsage & { id: string; share: number };

export type StatsRest = ConnectUsage & { count: number; share: number };

export type StatsBreakdown = { rows: StatsRow[]; rest: StatsRest | null };

export type DailySummary = { average: number; day: string; peak: number };

export const DEFAULT_STATS_RANGE: ConnectStatsRange = 30;

const LISTED_CONNECTIONS = 8;
const HEALTHY_RATE = 0.95;
const WEAK_RATE = 0.8;

export function statsDirections(connections: StatsConnections): StatsDirection[] {
  return STATS_DIRECTIONS.filter((direction) => connections[direction].length > 0);
}

export function usedDirection(stats: ConnectStats, offered: readonly StatsDirection[]): StatsDirection | null {
  return offered.find((direction) => stats[direction].totals.requests > 0) ?? null;
}

export function shownDirection(picked: StatsDirection | null, offered: readonly StatsDirection[]): StatsDirection | null {
  return picked && offered.includes(picked) ? picked : (offered[0] ?? null);
}

export function connectionsKey({ shares, links }: StatsConnections): string {
  return [...shares.map((share) => share.id), ...links.flatMap((link) => [link.id, ...link.accounts.map((account) => account.providerId)])]
    .sort()
    .join(" ");
}

export function dayDate(day: string): Date {
  return new Date(`${day}T00:00:00Z`);
}

export function successRate({ requests, errors }: Pick<ConnectStatsTotals, "requests" | "errors">): number | null {
  if (errors === null) return null;
  return requests > 0 ? Math.max(0, requests - errors) / requests : 0;
}

export function successTone(rate: number): Tone {
  if (rate >= HEALTHY_RATE) return "success";
  return rate >= WEAK_RATE ? "warning" : "danger";
}

export function dailySummary(daily: readonly ConnectStatsDay[], metric: StatsMetric): DailySummary | null {
  const busiest = daily.reduce<ConnectStatsDay | null>((best, day) => (day[metric] > (best?.[metric] ?? 0) ? day : best), null);
  if (!busiest) return null;
  const total = daily.reduce((sum, day) => sum + day[metric], 0);
  return { average: total / daily.length, day: busiest.day, peak: busiest[metric] };
}

function shareOf(requests: number, total: number): number {
  return total > 0 ? Math.min(1, requests / total) : 0;
}

function rowOf({ id, requests, tokens, cost }: ConnectStatsSlice, total: number): StatsRow {
  return { id, requests, tokens, cost, share: shareOf(requests, total) };
}

export function connectionBreakdown({ connections, totals }: ConnectStatsSide, labels: ReadonlyMap<string, string>): StatsBreakdown {
  const listed = connections.filter(({ id }) => labels.has(id)).slice(0, LISTED_CONNECTIONS);
  const folded = connections.filter((connection) => !listed.includes(connection));
  const usage = folded.reduce<ConnectUsage>(
    (sum, { requests, tokens, cost }) => ({ requests: sum.requests + requests, tokens: sum.tokens + tokens, cost: sum.cost + cost }),
    { requests: 0, tokens: 0, cost: 0 },
  );
  return {
    rows: listed.map((connection) => rowOf(connection, totals.requests)),
    rest: folded.length ? { ...usage, count: folded.length, share: shareOf(usage.requests, totals.requests) } : null,
  };
}

export function modelBreakdown({ models, otherModels, totals }: ConnectStatsSide): StatsBreakdown {
  return {
    rows: models.map((model) => rowOf(model, totals.requests)),
    rest: otherModels
      ? {
          count: otherModels.count,
          requests: otherModels.requests,
          tokens: otherModels.tokens,
          cost: otherModels.cost,
          share: shareOf(otherModels.requests, totals.requests),
        }
      : null,
  };
}
