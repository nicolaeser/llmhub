import type { EmbedMetric, EmbedPeriod, EmbedReading } from "@/types/embed";

const DAY_MS = 86_400_000;
const TODAY_SERIES_DAYS = 7;

export type UsageDay = { day: string; requests: number; errors: number; cost: number; tokens: number };

export type PeriodWindow = { from: string; to: string; seriesFrom: string; days: string[] };

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function startOfUtcDay(now: Date): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

function periodDays(period: EmbedPeriod, now: Date): number {
  switch (period) {
    case "today":
      return 1;
    case "7d":
      return 7;
    case "30d":
      return 30;
    case "month":
      return now.getUTCDate();
  }
}

export function periodWindow(period: EmbedPeriod, now: Date): PeriodWindow {
  const today = startOfUtcDay(now);
  const span = periodDays(period, now);
  const seriesSpan = period === "today" ? TODAY_SERIES_DAYS : Math.max(span, 2);
  const days = Array.from({ length: seriesSpan }, (_, index) => utcDay(today - (seriesSpan - 1 - index) * DAY_MS));
  return { from: utcDay(today - (span - 1) * DAY_MS), to: utcDay(today), seriesFrom: days[0]!, days };
}

function metricOf(metric: EmbedMetric, rows: readonly UsageDay[]): number {
  const sum = (pick: (row: UsageDay) => number) => rows.reduce((total, row) => total + pick(row), 0);
  switch (metric) {
    case "spend":
      return Math.round(sum((row) => row.cost) * 1e6) / 1e6;
    case "tokens":
      return sum((row) => row.tokens);
    case "error_rate": {
      const requests = sum((row) => row.requests);
      return requests ? sum((row) => row.errors) / requests : 0;
    }
    default:
      return sum((row) => row.requests);
  }
}

export function seriesValues(metric: EmbedMetric, rows: readonly UsageDay[], window: PeriodWindow): EmbedReading {
  const byDay = new Map(rows.map((row) => [row.day, row]));
  const inPeriod = rows.filter((row) => row.day >= window.from && row.day <= window.to);
  return {
    value: metricOf(metric, inPeriod),
    series: window.days.map((day) => {
      const row = byDay.get(day);
      return row ? metricOf(metric, [row]) : 0;
    }),
  };
}
