import { parseDate, parseDateTime } from "@internationalized/date";
import type { GuardrailLogFilter, LogFilterValues } from "@/types/logs";

const DAY_MS = 86_400_000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const WALL_CLOCK = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/;
const UTC_OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/i;

export const GUARDRAIL_LOG_FILTERS = ["", "any", "blocked", "flagged"] as const satisfies readonly GuardrailLogFilter[];

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function guardrailFilter(value: unknown): GuardrailLogFilter {
  return value === "any" || value === "blocked" || value === "flagged" ? value : "";
}

export function parseLogFilters(input: unknown): LogFilterValues {
  const rec = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  return {
    model: text(rec.model, 200),
    requestedModel: text(rec.requestedModel ?? rec.requested_model, 200),
    status: text(rec.status, 3),
    endpoint: text(rec.endpoint, 200),
    keyId: text(rec.keyId, 64),
    userId: text(rec.userId, 64),
    label: text(rec.label, 200),
    session: text(rec.session, 512),
    pii: rec.pii === true || rec.pii === "true" || rec.pii === "1",
    guardrail: guardrailFilter(rec.guardrail),
    guardrailHit: text(rec.guardrailHit ?? rec.guardrail_hit, 128),
    from: text(rec.from, 32),
    to: text(rec.to, 32),
  };
}

export function logFilterParams(filters: Partial<LogFilterValues>): Record<keyof LogFilterValues, string | null> {
  const value = (name: Exclude<keyof LogFilterValues, "pii">) => filters[name] || null;
  return {
    model: value("model"),
    requestedModel: value("requestedModel"),
    status: value("status"),
    endpoint: value("endpoint"),
    keyId: value("keyId"),
    userId: value("userId"),
    label: value("label"),
    session: value("session"),
    pii: filters.pii ? "1" : null,
    guardrail: value("guardrail"),
    guardrailHit: value("guardrailHit"),
    from: value("from"),
    to: value("to"),
  };
}

export function logFiltersFromSearch(search: string): LogFilterValues {
  return parseLogFilters(Object.fromEntries(new URLSearchParams(search)));
}

export function logsHref(filters: Partial<LogFilterValues>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(logFilterParams(filters))) {
    if (value !== null) params.set(name, value);
  }
  const query = params.toString();
  return query ? `/logs?${query}` : "/logs";
}

function wallClockInstant(value: string, timeZone: string, bound: "start" | "end"): string {
  if (DATE_ONLY.test(value)) {
    const day = parseDate(value);
    if (bound === "start") return day.toDate(timeZone).toISOString();
    return new Date(day.add({ days: 1 }).toDate(timeZone).getTime() - 1).toISOString();
  }
  if (WALL_CLOCK.test(value)) return parseDateTime(value).toDate(timeZone).toISOString();
  return value;
}

function zonedBound(value: string, timeZone: string, bound: "start" | "end"): string {
  try {
    return wallClockInstant(value, timeZone, bound);
  } catch {
    return value;
  }
}

export function zonedLogFilters(filters: LogFilterValues, timeZone: string): LogFilterValues {
  return {
    ...filters,
    from: zonedBound(filters.from, timeZone, "start"),
    to: zonedBound(filters.to, timeZone, "end"),
  };
}

function rangeInstant(value: string): Date | null {
  if (!value) return null;
  const date = new Date(DATE_ONLY.test(value) || UTC_OFFSET.test(value) ? value : `${value}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export type DateRange = { gte?: Date; lt?: Date; lte?: Date };

export function createdAtRange(from: string, to: string): DateRange | undefined {
  const range: DateRange = {};
  const start = rangeInstant(from);
  if (start) range.gte = start;
  const end = rangeInstant(to);
  if (end) {
    if (DATE_ONLY.test(to)) range.lt = new Date(end.getTime() + DAY_MS);
    else range.lte = end;
  }
  return Object.keys(range).length ? range : undefined;
}
