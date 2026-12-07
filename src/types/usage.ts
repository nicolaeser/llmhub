export type UsageQuery = {
  days: number;
  model: string;
  teamId: string;
  orgId: string;
  projectId: string;
  memberId: string;
  keyId: string;
  userId: string;
  labelKey: string;
  labelValue: string;
};

export type RequestLabel = { key: string; value: string };

export type TipItem = {
  name?: unknown;
  value?: unknown;
  dataKey?: unknown;
};

export type ModelPoint = {
  name: string;
  spend: number;
  prompt: number;
  completion: number;
};

export type SpendPoint = {
  name: string;
  spend: number;
};

export type HealthPoint = {
  name: string;
  errors?: number;
  rate429?: number;
};

export type BudgetForecast = {
  dailyAvg: number;
  projectedMonth: number;
  daysToExhaust: number | null;
  pctUsed: number | null;
};

export type UsageSlice = {
  day: string;
  keyId: string;
  teamId: string;
  orgId: string;
  projectId: string;
  memberId: string;
  userId: string;
  model: string;
  requests: number;
  errors: number;
  rateLimited: number;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: number;
  cacheSavings: number;
  purchaseCost?: number;
  label?: string;
};

export type ChargebackParts = {
  orgId: string;
  teamId: string;
  projectId: string;
  memberId: string;
  keyId: string;
  userId: string;
  model: string;
  label?: string;
};

export type SliceRow = {
  name: string;
  spend: number;
  purchase?: number;
  prompt: number;
  completion: number;
  requests?: number;
  errors?: number;
  rate429?: number;
  latency?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheSavings?: number;
};

export type UsageDay = { day: string; spend: number; requests: number; errors: number };

export type UsageSummary = {
  daily: UsageDay[];
  spend: number;
  tokens: number;
  count: number;
  errors: number;
  rate429: number;
  latency: number;
  cacheRead: number;
  cacheWrite: number;
  cacheSavings: number;
  cacheHitRate: number;
};

export type UsageTab = "overview" | "explorer" | "markups";

export type ExplorerDimension =
  | "model"
  | "org"
  | "team"
  | "project"
  | "member"
  | "key"
  | "user"
  | "provider"
  | "endpoint"
  | "agent";

export type ExplorerGroupBy = ExplorerDimension | `label:${string}`;

export type ExplorerMetric = "cost" | "requests" | "tokens" | "errors" | "cacheSavings";

export type ExplorerSource = "rollup" | "logs";

export type ExplorerSeriesMode = "daily" | "breakdown";

export type ExplorerQuery = UsageQuery & {
  groupBy: ExplorerGroupBy;
  breakdownBy: ExplorerGroupBy | "";
  metric: ExplorerMetric;
};

export type ExplorerRow = {
  id: string;
  label: string;
  cost: number;
  requests: number;
  errors: number;
  tokens: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheSavings: number;
  share: number;
  children?: ExplorerRow[];
};

export type ExplorerSeriesKey = {
  id: string;
  label: string;
};

export type ExplorerSeriesPoint = {
  key: string;
  label: string;
  values: Record<string, number>;
  total: number;
};

export type ExplorerTotals = {
  cost: number;
  requests: number;
  errors: number;
  tokens: number;
  cacheSavings: number;
};

export type ExplorerFilterOptions = {
  models: string[];
  orgs: string[];
  teams: string[];
  projects: string[];
  members: string[];
  keys: string[];
  users: string[];
  labelValues: string[];
  names: Record<string, string>;
};

export type CostExplorerPayload = {
  companyView: boolean;
  days: number;
  groupBy: ExplorerGroupBy;
  breakdownBy: ExplorerGroupBy | null;
  metric: ExplorerMetric;
  source: ExplorerSource;
  truncated: boolean;
  rowCap: number;
  filters: Omit<UsageQuery, "days">;
  totals: ExplorerTotals;
  rows: ExplorerRow[];
  seriesMode: ExplorerSeriesMode;
  seriesKeys: ExplorerSeriesKey[];
  series: ExplorerSeriesPoint[];
  availableDimensions: ExplorerDimension[];
  labelKeys: string[];
  filterOptions: ExplorerFilterOptions;
};
