import { asRecord } from "@/lib/gateway/core";
import { gatewayPath } from "@/lib/gateway/api-paths";
import { costOf } from "@/lib/gateway/billing/cost";
import { GateError } from "@/lib/gateway/errors";
import { groupBilling } from "@/lib/gateway/billing/price-schedule";
import { routePool } from "@/lib/gateway/routing/route-pool";
import { applyProviderServiceMode } from "@/lib/gateway/dispatch/service-mode";
import { outputTokenLimit, promptLength, tokensForLength } from "@/lib/gateway/billing/tokens";
import { requestChoices, snapshotOutput } from "@/lib/gateway/billing/output-fit";
import { tighterCap } from "@/lib/utils/budget";
import { cachedOperatorRates } from "@/lib/gateway/media/media-price-snapshot";
import { mediaSpecFor } from "@/lib/gateway/media/media-models";
import { plannedMeasure } from "@/lib/gateway/media/media-plan";
import { pricedMeasure, withSpecDefaults } from "@/lib/gateway/media/media-rates";
import { mediaRouteOf } from "@/lib/gateway/media/media-routes";
import type { JsonMap, Principal } from "@/types/gateway";
import type { BudgetLimits, CostCap, CostFilter, MediaCostPlan, RequestTokens, TokenUsage } from "@/types/billing";
import type { MediaRate } from "@/types/media";
import type { ResolvedModelGroup, ResolvedDeployment } from "@/types/routing";

export const MAX_COST_HEADER = "x-hub-max-cost";

const COST_REJECTIONS = new Set(["cost_limit_exceeded", "budget_exceeded"]);

export function requestTokens(body: JsonMap): RequestTokens {
  return { prompt: tokensForLength(promptLength(body)), completion: outputTokenLimit(body) * requestChoices(body) };
}

function plannedWebSearches(body: JsonMap): number {
  const tools = Array.isArray(body.tools) ? body.tools : [];
  return tools.reduce<number>((sum, tool) => {
    const rec = asRecord(tool);
    if (typeof rec?.type !== "string" || !rec.type.startsWith("web_search_")) return sum;
    const uses = typeof rec.max_uses === "number" && rec.max_uses >= 1 ? Math.floor(rec.max_uses) : 1;
    return sum + uses;
  }, 0);
}

export function estimateCost(
  dep: ResolvedDeployment,
  group: ResolvedModelGroup,
  body: JsonMap,
  tokens: RequestTokens,
  at: Date,
  endpoint = "",
): number {
  if (routePool(dep) === "subscription") return 0;
  const served = gatewayPath(endpoint) === "/v1/systemone"
    ? body
    : applyProviderServiceMode(dep.kind, body, group.strategy, dep.model).body;
  const usage: Partial<TokenUsage> = {
    prompt_tokens: tokens.prompt,
    completion_tokens: tokens.completion,
    ...(typeof served.service_tier === "string" ? { service_tier: served.service_tier } : {}),
    ...(typeof served.speed === "string" ? { speed: served.speed } : {}),
    web_search_requests: plannedWebSearches(body),
  };
  return costOf(dep, usage, group.alias === "auto" ? undefined : groupBilling(group, at));
}

export function estimateMediaCost(
  dep: ResolvedDeployment,
  group: ResolvedModelGroup,
  body: JsonMap,
  media: MediaCostPlan,
  at: Date,
  endpoint: string,
  operator: readonly MediaRate[] | null | undefined,
): number {
  if (routePool(dep) === "subscription") return 0;
  const spec = mediaSpecFor([dep.model, group.alias]);
  const planned = plannedMeasure(media.operation, body, spec, media.form);
  const measure = spec ? withSpecDefaults(planned, spec.defaults) : planned;
  for (const rates of [operator, spec?.rates]) {
    if (!rates?.length) continue;
    const priced = pricedMeasure(measure, rates);
    if (priced.matched) return priced.total;
  }
  return estimateCost(dep, group, body, requestTokens(body), at, endpoint);
}

function formFields(form: FormData): JsonMap {
  const fields: JsonMap = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") fields[key] = value;
  }
  return fields;
}

export function maxCostHeader(headers: Headers): number | null {
  const raw = headers.get(MAX_COST_HEADER);
  if (raw === null) return null;
  const value = Number(raw.trim());
  if (!raw.trim() || !Number.isFinite(value) || value <= 0) {
    throw new GateError(400, "invalid_request", `${MAX_COST_HEADER} must be a positive number`);
  }
  return value;
}

export function capRequestCost(principal: Principal, budget: BudgetLimits, maxCost: number | null): void {
  if (!principal.trace) return;
  const keyLimit = principal.key?.max_request_cost ?? 0;
  let cap = budget.cap;
  if (keyLimit > 0) cap = tighterCap(cap, { limit: keyLimit, budget: null });
  if (maxCost !== null) cap = tighterCap(cap, { limit: maxCost, budget: null });
  principal.trace.costCap = cap;
  principal.trace.ceilings = budget.ceilings;
}

function mediaCostFilter(principal: Principal, body: JsonMap, media: MediaCostPlan): CostFilter | undefined {
  const trace = principal.trace!;
  const cap = trace.costCap ?? null;
  const ceilings = trace.ceilings ?? [];
  if (!cap && !ceilings.length) return undefined;
  const at = new Date();
  return {
    cap,
    estimate: (dep, group) =>
      estimateMediaCost(dep, group, body, media, at, trace.endpoint, cachedOperatorRates(group.alias)),
    hold: ceilings.length ? { principal, body, ceilings, output: snapshotOutput(body), holds: [], media } : null,
  };
}

export function costFilter(
  principal: Principal,
  body: JsonMap | null | undefined,
  form?: FormData,
): CostFilter | undefined {
  const trace = principal.trace;
  const operation = trace ? mediaRouteOf(trace.endpoint)?.operation : undefined;
  if (trace && operation) {
    const fields = body ?? (form ? formFields(form) : null);
    return fields ? mediaCostFilter(principal, fields, { operation, ...(form ? { form } : {}) }) : undefined;
  }
  if (!trace || !body) return undefined;
  const cap = trace.costCap ?? null;
  const ceilings = trace.ceilings ?? [];
  if (!cap && !ceilings.length) return undefined;
  const tokens = requestTokens(body);
  const at = new Date();
  return {
    cap,
    estimate: (dep, group) => estimateCost(dep, group, body, tokens, at, trace.endpoint),
    hold: ceilings.length ? { principal, body, ceilings, output: snapshotOutput(body), holds: [] } : null,
  };
}

function amount(value: number): string {
  return value.toFixed(6);
}

export function costRejection(cap: CostCap, estimate: number): GateError {
  if (cap.budget) {
    return new GateError(
      429,
      "budget_exceeded",
      `estimated request cost ${amount(estimate)} exceeds the remaining ${cap.budget} budget of ${amount(cap.limit)}`,
    );
  }
  return new GateError(
    400,
    "cost_limit_exceeded",
    `estimated request cost ${amount(estimate)} exceeds the per-request limit of ${amount(cap.limit)}`,
  );
}

export function costRejected(err: unknown): boolean {
  return err instanceof GateError && COST_REJECTIONS.has(err.code);
}
