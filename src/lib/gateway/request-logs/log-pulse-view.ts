import type { LogPulseMinute, LogPulseTotals } from "@/types/logs";

export const PULSE_MINUTE_MS = 60_000;
export const PULSE_WINDOW_MINUTES = 30;
export const PULSE_RECENT_MINUTES = 5;

export type PulseRow = {
  createdMs: number;
  status: number;
  promptTokens: number;
  completionTokens: number;
  cost: number;
};

export function minuteStart(ms: number): number {
  return Math.floor(ms / PULSE_MINUTE_MS) * PULSE_MINUTE_MS;
}

export function pulseWindowStart(nowMs: number, windowMinutes = PULSE_WINDOW_MINUTES): number {
  return minuteStart(nowMs) - (windowMinutes - 1) * PULSE_MINUTE_MS;
}

function emptyMinute(at: number): LogPulseMinute {
  return { at, ok: 0, rejected: 0, failed: 0, inputTokens: 0, outputTokens: 0, cost: 0 };
}

export function pulseMinutes(rows: readonly PulseRow[]): LogPulseMinute[] {
  const byMinute = new Map<number, LogPulseMinute>();
  for (const row of rows) {
    const at = minuteStart(row.createdMs);
    const minute = byMinute.get(at) ?? emptyMinute(at);
    if (row.status >= 500) minute.failed += 1;
    else if (row.status >= 400) minute.rejected += 1;
    else minute.ok += 1;
    minute.inputTokens += row.promptTokens;
    minute.outputTokens += row.completionTokens;
    minute.cost += row.cost;
    byMinute.set(at, minute);
  }
  return [...byMinute.values()].sort((a, b) => a.at - b.at);
}

export function pulseSeries(
  minutes: readonly LogPulseMinute[],
  fromMs: number,
  nowMs: number,
  windowMinutes = PULSE_WINDOW_MINUTES,
): LogPulseMinute[] {
  const end = minuteStart(nowMs);
  const start = Math.max(minuteStart(fromMs), pulseWindowStart(nowMs, windowMinutes));
  const known = new Map(minutes.map((minute) => [minute.at, minute]));
  const series: LogPulseMinute[] = [];
  for (let at = start; at <= end; at += PULSE_MINUTE_MS) series.push(known.get(at) ?? emptyMinute(at));
  return series;
}

export function pulseTotals(
  minutes: readonly LogPulseMinute[],
  nowMs: number,
  recentMinutes = PULSE_RECENT_MINUTES,
): LogPulseTotals {
  const start = pulseWindowStart(nowMs, recentMinutes);
  const totals: LogPulseTotals = { requests: 0, ok: 0, rejected: 0, failed: 0, inputTokens: 0, outputTokens: 0, cost: 0 };
  for (const minute of minutes) {
    if (minute.at < start || minute.at > nowMs) continue;
    totals.ok += minute.ok;
    totals.rejected += minute.rejected;
    totals.failed += minute.failed;
    totals.inputTokens += minute.inputTokens;
    totals.outputTokens += minute.outputTokens;
    totals.cost += minute.cost;
  }
  totals.requests = totals.ok + totals.rejected + totals.failed;
  return totals;
}
