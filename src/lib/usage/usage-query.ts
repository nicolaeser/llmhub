import { labelKey } from "@/lib/usage/labels";
import type {
  ExplorerDimension,
  ExplorerGroupBy,
  ExplorerMetric,
  ExplorerQuery,
  UsageQuery,
} from "@/types/usage";

export const USAGE_RANGES = [7, 14, 30, 90] as const;

export const EXPLORER_RANGES = [1, 7, 14, 30, 90] as const;

export const EXPLORER_DIMENSIONS = [
  "model",
  "org",
  "team",
  "project",
  "member",
  "key",
  "user",
  "provider",
  "endpoint",
  "agent",
] as const satisfies readonly ExplorerDimension[];

export const LOG_DIMENSIONS = ["provider", "endpoint", "agent"] as const satisfies readonly ExplorerDimension[];

export const EXPLORER_METRICS = [
  "cost",
  "requests",
  "tokens",
  "errors",
  "cacheSavings",
] as const satisfies readonly ExplorerMetric[];

export const EXPLORER_OTHER_ID = "__other__";
export const EXPLORER_CHART_TOP = 6;
export const EXPLORER_BREAKDOWN_GROUPS = 8;

const DIMENSION_SET = new Set<string>(EXPLORER_DIMENSIONS);
const LOG_DIMENSION_SET = new Set<string>(LOG_DIMENSIONS);
const METRIC_SET = new Set<string>(EXPLORER_METRICS);
const LABEL_PREFIX = "label:";

export const DEFAULT_USAGE_QUERY: UsageQuery = {
  days: 14,
  model: "",
  teamId: "",
  orgId: "",
  projectId: "",
  memberId: "",
  keyId: "",
  userId: "",
  labelKey: "",
  labelValue: "",
};

export const DEFAULT_EXPLORER_QUERY: ExplorerQuery = {
  ...DEFAULT_USAGE_QUERY,
  groupBy: "model",
  breakdownBy: "",
  metric: "cost",
};

const FILTER_KEYS = [
  "model",
  "orgId",
  "teamId",
  "projectId",
  "memberId",
  "keyId",
  "userId",
  "labelKey",
  "labelValue",
] as const;

type UsageFilterKey = (typeof FILTER_KEYS)[number];
type ExplorerParamKey = "days" | "groupBy" | "breakdownBy" | "metric" | UsageFilterKey;

const MAX_FILTER_LENGTH = 200;

function filterValue(value: string | null): string {
  return (value ?? "").trim().slice(0, MAX_FILTER_LENGTH);
}

export function parseExplorerGroupBy(raw: unknown): ExplorerGroupBy | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith(LABEL_PREFIX)) {
    const key = labelKey(trimmed.slice(LABEL_PREFIX.length));
    return key ? (`${LABEL_PREFIX}${key}` as ExplorerGroupBy) : null;
  }
  return DIMENSION_SET.has(lower) ? (lower as ExplorerDimension) : null;
}

export function parseExplorerMetric(raw: unknown): ExplorerMetric | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "cache_savings") return "cacheSavings";
  return METRIC_SET.has(trimmed) ? (trimmed as ExplorerMetric) : null;
}

export function labelKeyOfGroup(dimension: ExplorerGroupBy | "" | null | undefined): string {
  if (!dimension || !dimension.startsWith(LABEL_PREFIX)) return "";
  return dimension.slice(LABEL_PREFIX.length);
}

export function isLogDimension(dimension: ExplorerGroupBy | "" | null | undefined): boolean {
  return Boolean(dimension && LOG_DIMENSION_SET.has(dimension));
}

export function usageQueryFromSearch(search: string): UsageQuery {
  const params = new URLSearchParams(search);
  const days = Number(params.get("days"));
  const query: UsageQuery = {
    ...DEFAULT_USAGE_QUERY,
    days: USAGE_RANGES.find((range) => range === days) ?? DEFAULT_USAGE_QUERY.days,
  };
  for (const key of FILTER_KEYS) query[key] = filterValue(params.get(key));
  return query;
}

export function usageQueryParams(query: UsageQuery): Record<"days" | UsageFilterKey, string | null> {
  const params: Record<"days" | UsageFilterKey, string | null> = {
    days: query.days === DEFAULT_USAGE_QUERY.days ? null : String(query.days),
    model: null,
    orgId: null,
    teamId: null,
    projectId: null,
    memberId: null,
    keyId: null,
    userId: null,
    labelKey: null,
    labelValue: null,
  };
  for (const key of FILTER_KEYS) params[key] = query[key] || null;
  return params;
}

export function explorerQueryFromSearch(search: string): ExplorerQuery {
  const params = new URLSearchParams(search);
  const days = Number(params.get("days"));
  const groupBy = parseExplorerGroupBy(params.get("groupBy")) ?? DEFAULT_EXPLORER_QUERY.groupBy;
  const parsedBreakdown = parseExplorerGroupBy(params.get("breakdownBy"));
  const breakdownBy = parsedBreakdown && parsedBreakdown !== groupBy ? parsedBreakdown : "";
  const metric = parseExplorerMetric(params.get("metric")) ?? DEFAULT_EXPLORER_QUERY.metric;
  const query: ExplorerQuery = {
    ...DEFAULT_EXPLORER_QUERY,
    days: EXPLORER_RANGES.find((range) => range === days) ?? DEFAULT_EXPLORER_QUERY.days,
    groupBy,
    breakdownBy,
    metric,
  };
  for (const key of FILTER_KEYS) query[key] = filterValue(params.get(key));
  return query;
}

export function explorerQueryParams(query: ExplorerQuery): Record<ExplorerParamKey, string | null> {
  const params: Record<ExplorerParamKey, string | null> = {
    days: query.days === DEFAULT_EXPLORER_QUERY.days ? null : String(query.days),
    groupBy: query.groupBy === DEFAULT_EXPLORER_QUERY.groupBy ? null : query.groupBy,
    breakdownBy: query.breakdownBy && query.breakdownBy !== query.groupBy ? query.breakdownBy : null,
    metric: query.metric === DEFAULT_EXPLORER_QUERY.metric ? null : query.metric,
    model: null,
    orgId: null,
    teamId: null,
    projectId: null,
    memberId: null,
    keyId: null,
    userId: null,
    labelKey: null,
    labelValue: null,
  };
  for (const key of FILTER_KEYS) params[key] = query[key] || null;
  return params;
}

export function usageHref(filters: Partial<UsageQuery>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(usageQueryParams({ ...DEFAULT_USAGE_QUERY, ...filters }))) {
    if (value !== null) params.set(name, value);
  }
  const query = params.toString();
  return query ? `/usage?${query}` : "/usage";
}
