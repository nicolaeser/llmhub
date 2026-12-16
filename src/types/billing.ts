import type { JsonMap, Principal } from "@/types/gateway";
import type { ResolvedDeployment, ResolvedModelGroup } from "@/types/routing";
import type { BudgetKind } from "@/types/structure";
import type { MediaOperation } from "@/types/media";

export type SpendHolder = {
  id: string;
  spend: string;
  maxBudget: string;
  budgetDuration: string;
  budgetMode: string;
  budgetOverrunPct: number | null;
  spendResetAt: Date | null;
  createdAt: Date;
};

export type CostRates = {
  cost_input_per_1k: number;
  cost_output_per_1k: number;
};

export type PriceWindowRates = CostRates & {
  start_minute: number;
  end_minute: number;
};

export type PriceSchedule = {
  price: CostRates;
  time_zone: string;
  windows: PriceWindowRates[];
};

export type BillingGroup = {
  alias: string;
  billing_mode: string;
  price_input_per_1k: number;
  price_output_per_1k: number;
  price_time_zone: string;
  price_windows: PriceWindowRates[];
  deployments: CostRates[];
};

export type BillingContext = {
  mode: string;
  peers: CostRates[];
  price?: CostRates;
};

export type PriceFactors = {
  input: number;
  output: number;
  cacheRead: number;
};

export type CacheTokens = {
  read: number;
  written: number;
  writtenLong: number;
};

type PromptTokenDetails = { cached_tokens: number };

export type TokenUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation_1h_input_tokens?: number;
  prompt_tokens_details?: PromptTokenDetails;
  service_tier?: string;
  speed?: string;
  inference_geo?: string;
  web_search_requests?: number;
  cost?: number;
};

export type RequestTokens = {
  prompt: number;
  completion: number;
};

export type CostCap = {
  limit: number;
  budget: BudgetKind | null;
};

export type BudgetCeiling = {
  kind: BudgetKind;
  id: string;
  limit: number;
};

export type BudgetLimits = {
  cap: CostCap | null;
  ceilings: BudgetCeiling[];
};

export type OutputSnapshot = {
  limits: [string, unknown][];
  thinking: unknown;
};

export type MediaCostPlan = { operation: MediaOperation; form?: FormData };

export type HoldPlan = {
  principal: Principal;
  body: JsonMap;
  ceilings: BudgetCeiling[];
  output: OutputSnapshot;
  holds: string[];
  media?: MediaCostPlan;
};

export type HoldSizing = {
  base: number;
  wanted: number;
  minimum: number;
  perChoice: number;
  floorPerChoice: number;
};

export type HoldOutcome =
  | { granted: true; holdId: string; amount: number }
  | { granted: false; available: number; binding: BudgetKind | null };

export type CostFilter = {
  cap: CostCap | null;
  estimate: (dep: ResolvedDeployment, group: ResolvedModelGroup) => number;
  hold: HoldPlan | null;
};
