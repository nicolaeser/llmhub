import "server-only";
import { usageWindowStart } from "@/lib/usage/usage-totals";
import type { ConnectStatsDay, ConnectStatsSide, ConnectStatsSlice, ConnectStatsTotals } from "@/types/connect";

export const CONNECT_STATS_TOP_MODELS = 8;

type Volume = Omit<ConnectStatsSlice, "id">;

export type ConnectStatsPeriod = Pick<ConnectStatsSide, "from" | "to" | "days"> & { calendar: string[] };

export type ConnectStatsFailures = Pick<ConnectStatsTotals, "errors" | "rateLimited">;

export type ConnectStatsRecord = Omit<ConnectStatsTotals, "avgLatencyMs" | keyof ConnectStatsFailures> & {
  day: string;
  connectionId: string;
  latencyMs: number;
};

export function connectStatsPeriod(range: number, retentionDays: number, now: Date): ConnectStatsPeriod {
  const days = retentionDays > 0 ? Math.max(1, Math.min(range, Math.trunc(retentionDays))) : range;
  const calendar = Array.from({ length: days }, (_, index) => usageWindowStart(days - index, now));
  return { from: calendar[0]!, to: calendar[days - 1]!, days, calendar };
}

function sumVolume(rows: Volume[]): Volume {
  return rows.reduce(
    (sum, row) => ({
      requests: sum.requests + row.requests,
      tokens: sum.tokens + row.tokens,
      cost: sum.cost + row.cost,
    }),
    { requests: 0, tokens: 0, cost: 0 },
  );
}

function volumeOf(record: ConnectStatsRecord): Volume {
  return {
    requests: record.requests,
    tokens: record.promptTokens + record.completionTokens,
    cost: record.cost,
  };
}

function byRequests(a: ConnectStatsSlice, b: ConnectStatsSlice): number {
  return b.requests - a.requests || (a.id < b.id ? -1 : 1);
}

export function rankSlices(rows: ConnectStatsSlice[], ids: string[] = []): ConnectStatsSlice[] {
  const grouped = new Map<string, Volume[]>(ids.map((id) => [id, []]));
  for (const { id, ...volume } of rows) {
    const group = grouped.get(id);
    if (group) group.push(volume);
    else grouped.set(id, [volume]);
  }
  return [...grouped].map(([id, volumes]) => ({ id, ...sumVolume(volumes) })).sort(byRequests);
}

function totalsOf(records: ConnectStatsRecord[], failures: ConnectStatsFailures): ConnectStatsTotals {
  const sum = (pick: (record: ConnectStatsRecord) => number) => records.reduce((total, record) => total + pick(record), 0);
  const requests = sum((record) => record.requests);
  return {
    requests,
    ...failures,
    promptTokens: sum((record) => record.promptTokens),
    completionTokens: sum((record) => record.completionTokens),
    cacheReadTokens: sum((record) => record.cacheReadTokens),
    cost: sum((record) => record.cost),
    avgLatencyMs: requests ? Math.round(sum((record) => record.latencyMs) / requests) : null,
  };
}

function dailyOf(calendar: string[], records: ConnectStatsRecord[]): ConnectStatsDay[] {
  const byDay = new Map(rankSlices(records.map((record) => ({ id: record.day, ...volumeOf(record) }))).map(({ id, ...volume }) => [id, volume]));
  return calendar.map((day) => ({ day, ...(byDay.get(day) ?? sumVolume([])) }));
}

export function connectStatsSide(
  { calendar, ...period }: ConnectStatsPeriod,
  failures: ConnectStatsFailures,
  connectionIds: string[] = [],
  records: ConnectStatsRecord[] = [],
  modelRows: ConnectStatsSlice[] = [],
): ConnectStatsSide {
  const models = rankSlices(modelRows);
  const rest = models.slice(CONNECT_STATS_TOP_MODELS);
  return {
    ...period,
    totals: totalsOf(records, failures),
    daily: dailyOf(calendar, records),
    connections: rankSlices(
      records.map((record) => ({ id: record.connectionId, ...volumeOf(record) })),
      connectionIds,
    ),
    models: models.slice(0, CONNECT_STATS_TOP_MODELS),
    otherModels: rest.length ? { count: rest.length, ...sumVolume(rest) } : null,
  };
}
