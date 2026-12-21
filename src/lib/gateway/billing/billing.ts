import "server-only";
import db, { type Tx } from "@/lib/db/prisma";
import { isTransactionTimeout } from "@/lib/db/errors";
import { rollups } from "@/lib/db/rollups";
import { atomic } from "@/lib/db/sql";
import { cacheSavingsOf, cacheTokens, costOf } from "@/lib/gateway/billing/cost";
import { groupBilling, PRICE_WINDOW_FIELDS, priceAt, priceWindowRates } from "@/lib/gateway/billing/price-schedule";
import { capExceeded, periodElapsed } from "@/lib/gateway/billing/period";
import { incrementRateWindow } from "@/lib/rate-limit/shared";
import { money } from "@/lib/utils/money";
import { ownerId } from "@/lib/gateway/core";
import { modelAlias, plainModel } from "@/lib/gateway/catalog/model-alias";
import { writeRequestLog } from "@/lib/gateway/request-logs/request-log";
import { requestLabels } from "@/lib/gateway/billing/label-keys";
import { CLIENT_CLOSED_STATUS, GateError } from "@/lib/gateway/errors";
import { applyMarkup, markupRuleOf, pickMarkup, scaleByMarkup } from "@/lib/gateway/billing/markup-policy";
import { releaseHolds, settleHolds } from "@/lib/gateway/billing/budget-hold";
import { budgetCeiling, budgetMode, tighterCap } from "@/lib/utils/budget";
import { embeddingInputTokens, tokenCount } from "@/lib/gateway/billing/tokens";
import { markUsed } from "@/lib/gateway/billing/last-used";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { notifyLive } from "@/lib/updates/live-topics";
import type { Principal } from "@/types/gateway";
import type { SpendHolder, BillingContext, BillingGroup, BudgetCeiling, BudgetLimits, CostCap, TokenUsage } from "@/types/billing";
import type { Deployment } from "@/types/routing";
import type { BudgetKind } from "@/types/structure";
import type { MarkupTarget } from "@/types/pricing";
import type { ResponseCacheColumns, ResponseCacheUsage } from "@/types/cache";
import type { RequestLabel } from "@/types/usage";
import type { MediaCapture, MediaCharge } from "@/types/media";

const METERING_TRANSACTION = { timeout: 20_000 } as const;
const METERING_ATTEMPTS = 3;

async function commitMetering(writes: (tx: Tx) => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await db.transaction(writes, METERING_TRANSACTION);
      return;
    } catch (err) {
      if (attempt >= METERING_ATTEMPTS || !isTransactionTimeout(err)) throw err;
      logger.warn("billing.metering_retry", { attempt, ...errorFields(err) });
    }
  }
}

const HOLDER_FIELDS = ["id", "spend", "maxBudget", "budgetDuration", "budgetMode", "budgetOverrunPct", "spendResetAt", "createdAt"] as const;

export function boostKey(type: string, id: string): string {
  return `${type}:${id}`;
}

export async function activeBoosts(holders: { kind: BudgetKind; id: string }[], now: Date): Promise<Map<string, number>> {
  const extras = new Map<string, number>();
  if (!holders.length) return extras;
  const rows = await db.orm.public.TempBudget.select("entityType", "entityId", "amount")
    .where((boost, { fns }) =>
      fns.and(boost.until.gt(now), fns.or(...holders.map((holder) => fns.and(boost.entityType.eq(holder.kind), boost.entityId.eq(holder.id))))),
    )
    .all();
  for (const row of rows) {
    const key = boostKey(row.entityType, row.entityId);
    extras.set(key, (extras.get(key) ?? 0) + money(row.amount));
  }
  return extras;
}

function loadHolder(kind: BudgetKind, id: string): Promise<SpendHolder | null> {
  switch (kind) {
    case "key":
      return db.orm.public.VirtualKey.select(...HOLDER_FIELDS)
        .where({ id })
        .first();
    case "user":
      return db.orm.public.User.select(...HOLDER_FIELDS)
        .where({ id })
        .first();
    case "member":
      return db.orm.public.Member.select(...HOLDER_FIELDS)
        .where({ id })
        .first();
    case "project":
      return db.orm.public.Project.select(...HOLDER_FIELDS)
        .where({ id })
        .first();
    case "team":
      return db.orm.public.Team.select(...HOLDER_FIELDS)
        .where({ id })
        .first();
    case "org":
      return db.orm.public.Organization.select(...HOLDER_FIELDS)
        .where({ id })
        .first();
  }
}

async function spendAfterReset(kind: BudgetKind, row: SpendHolder, now: Date): Promise<number> {
  if (!periodElapsed(row.budgetDuration, row.spendResetAt, now, row.createdAt)) {
    return money(row.spend);
  }
  const where = { id: row.id, spendResetAt: row.spendResetAt };
  const data = { spend: "0", spendResetAt: now };
  switch (kind) {
    case "key":
      await db.orm.public.VirtualKey.where(where).updateAndCount(data);
      break;
    case "user":
      await db.orm.public.User.where(where).updateAndCount(data);
      break;
    case "member":
      await db.orm.public.Member.where(where).updateAndCount(data);
      break;
    case "project":
      await db.orm.public.Project.where(where).updateAndCount(data);
      break;
    case "team":
      await db.orm.public.Team.where(where).updateAndCount(data);
      break;
    case "org":
      await db.orm.public.Organization.where(where).updateAndCount(data);
      break;
  }
  return 0;
}

export function budgetChain(principal: Principal): { kind: BudgetKind; id: string }[] {
  const chain: { kind: BudgetKind; id: string }[] = [
    { kind: "key", id: principal.key?.token_id ?? "" },
    { kind: "user", id: principal.userId },
    { kind: "member", id: principal.memberId },
    { kind: "project", id: principal.key?.project_id ?? "" },
    { kind: "team", id: principal.teamId },
    { kind: "org", id: principal.orgId },
  ];
  return chain.filter((link) => link.id);
}

export async function assertBudget(principal: Principal): Promise<BudgetLimits> {
  const now = new Date();
  const chain = budgetChain(principal);
  const rows = await Promise.all(chain.map((link) => loadHolder(link.kind, link.id)));
  const capped = chain.flatMap((link, index) => {
    const row = rows[index];
    return row && money(row.maxBudget) > 0 ? [{ kind: link.kind, id: row.id }] : [];
  });
  const boosts = await activeBoosts(capped, now);
  let tightest: CostCap | null = null;
  const ceilings: BudgetCeiling[] = [];
  for (const [index, link] of chain.entries()) {
    const row = rows[index];
    if (!row) continue;
    const spend = await spendAfterReset(link.kind, row, now);
    const maxBudget = money(row.maxBudget);
    if (!(maxBudget > 0)) continue;
    const extra = boosts.get(boostKey(link.kind, row.id)) ?? 0;
    if (capExceeded(spend, maxBudget, extra)) {
      throw new GateError(429, "budget_exceeded", `${link.kind} budget exceeded`);
    }
    const ceiling = budgetCeiling(maxBudget + extra, budgetMode(row.budgetMode), row.budgetOverrunPct);
    if (ceiling === null) tightest = tighterCap(tightest, { limit: maxBudget + extra - spend, budget: link.kind });
    else ceilings.push({ kind: link.kind, id: row.id, limit: ceiling });
  }
  return { cap: tightest, ceilings };
}

export async function assertRate(principal: Principal): Promise<void> {
  const key = principal.key;
  const id = ownerId(principal);
  if (!id) return;
  const { rpm, tpm, resetAt } = await incrementRateWindow(id, 1, 0);
  if (key?.rpm_limit && rpm > key.rpm_limit) {
    throw new GateError(429, "rate_limit_exceeded", "rpm exceeded", { retryAt: resetAt });
  }
  if (key?.tpm_limit && tpm >= key.tpm_limit) {
    throw new GateError(429, "rate_limit_exceeded", "tpm exceeded", { retryAt: resetAt });
  }
  if (principal.teamId) {
    const team = await db.orm.public.Team.select("rpmLimit", "tpmLimit").where({ id: principal.teamId }).first();
    if (team) {
      const teamWindow = await incrementRateWindow(`team:${principal.teamId}`, 1, 0);
      if (team.rpmLimit > 0 && teamWindow.rpm > team.rpmLimit) {
        throw new GateError(429, "rate_limit_exceeded", "team rpm exceeded", { retryAt: teamWindow.resetAt });
      }
      if (team.tpmLimit > 0 && teamWindow.tpm >= team.tpmLimit) {
        throw new GateError(429, "rate_limit_exceeded", "team tpm exceeded", { retryAt: teamWindow.resetAt });
      }
    }
  }
}

async function billingContext(dep: Deployment | null | undefined, at: Date): Promise<BillingContext> {
  if (!dep?.id) return { mode: "routed", peers: dep ? [dep] : [] };
  const row = await db.orm.public.Deployment.select("id")
    .include("group", (group) =>
      group
        .select("billingMode", "priceInput", "priceOutput", "priceTimeZone")
        .include("priceWindows", (windows) => windows.select(...PRICE_WINDOW_FIELDS).orderBy((window) => window.startMinute.asc()))
        .include("deployments", (deployments) => deployments.select("costInput", "costOutput")),
    )
    .where({ id: dep.id })
    .first();
  const group = row?.group;
  if (!group) return { mode: "routed", peers: [dep] };
  return {
    mode: group.billingMode || "routed",
    peers: group.deployments.map((item) => ({
      cost_input_per_1k: money(item.costInput),
      cost_output_per_1k: money(item.costOutput),
    })),
    price: priceAt(
      {
        price: {
          cost_input_per_1k: money(group.priceInput),
          cost_output_per_1k: money(group.priceOutput),
        },
        time_zone: group.priceTimeZone,
        windows: group.priceWindows.map(priceWindowRates),
      },
      at,
    ),
  };
}

export async function markupPercent(target: MarkupTarget): Promise<number> {
  const rows = await db.orm.public.PriceMarkup.select("id", "orgId", "teamId", "projectId", "model", "percent")
    .where((markup, { fns }) =>
      fns.or(
        fns.and(markup.orgId.isNull(), markup.teamId.isNull(), markup.projectId.isNull()),
        ...(target.orgId ? [markup.orgId.eq(target.orgId)] : []),
        ...(target.teamId ? [markup.teamId.eq(target.teamId)] : []),
        ...(target.projectId ? [markup.projectId.eq(target.projectId)] : []),
      ),
    )
    .orderBy((markup) => markup.createdAt.asc())
    .all();
  return pickMarkup(rows.map(markupRuleOf), target)?.percent ?? 0;
}

export function responseCacheColumns(responseCache: ResponseCacheUsage | undefined, cost: number): ResponseCacheColumns {
  const event = responseCache?.event;
  const hit = responseCache && (event === "hit" || event === "semantic_hit") ? responseCache : null;
  return {
    responseCacheHits: hit ? 1 : 0,
    responseCacheSemanticHits: event === "semantic_hit" ? 1 : 0,
    responseCacheMisses: event === "miss" ? 1 : 0,
    responseCacheSavedTokens: hit ? Math.max(0, Math.round(hit.savedTokens ?? 0)) : 0,
    responseCacheSavedCost: hit ? Math.max(0, hit.savedCost ?? 0) : 0,
    responseCacheLookupCost: event === "lookup" ? cost : 0,
  };
}

async function labelsOrNone(principal: Principal, request: unknown): Promise<RequestLabel[]> {
  try {
    return await requestLabels(principal, request);
  } catch (err) {
    logger.warn("billing.labels_failed", { keyId: principal.key?.token_id ?? "", ...errorFields(err) });
    return [];
  }
}

export async function recordUsage(input: {
  principal: Principal;
  model: string;
  requestedModel?: string;
  deployment?: Deployment | null;
  group?: BillingGroup | null;
  usage?: Partial<TokenUsage>;
  status: number;
  outcome: string;
  latencyMs: number;
  tag?: string;
  stream?: boolean;
  request?: unknown;
  response?: unknown;
  error?: unknown;
  responseCache?: ResponseCacheUsage;
  media?: MediaCharge;
}): Promise<number> {
  const model = plainModel(input.model);
  const requestedModel = input.requestedModel ?? input.principal.trace?.requestedModel ?? modelAlias(input.model);
  const usage = input.usage ?? {};
  const prompt = usage.prompt_tokens ?? 0;
  const completion = usage.completion_tokens ?? 0;
  const startedAt = new Date(Date.now() - Math.max(0, input.latencyMs));
  const billing =
    input.group && input.group.alias !== "auto" ? groupBilling(input.group, startedAt) : await billingContext(input.deployment, startedAt);
  const cache = cacheTokens(usage);
  const keyId = input.principal.key?.token_id ?? "";
  const userId = input.principal.userId;
  const teamId = input.principal.teamId;
  const orgId = input.principal.orgId;
  const projectId = input.principal.key?.project_id ?? "";
  const memberId = input.principal.memberId;
  const mediaListed = input.media?.listed ?? null;
  const purchaseCost = mediaListed === null ? costOf(input.deployment, usage) : (input.media?.purchase ?? mediaListed);
  const listed = mediaListed === null ? costOf(input.deployment, usage, billing) : mediaListed;
  const percent = listed ? await markupPercent({ orgId, teamId, projectId, model }) : 0;
  const cost = percent ? applyMarkup(listed, percent) : listed;
  const cacheSavings = mediaListed === null ? scaleByMarkup(cacheSavingsOf(input.deployment, usage, billing), percent) : 0;
  const media = input.media ? mediaCapture(input.media, { purchase: purchaseCost, listed, markupPercent: percent, cost }) : undefined;

  const day = new Date().toISOString().slice(0, 10);
  const slice = { day, keyId, teamId, orgId, projectId, memberId, userId, model };
  const failed = input.status >= 400 && input.status !== CLIENT_CLOSED_STATUS ? 1 : 0;
  const limited = input.status === 429 ? 1 : 0;
  const responseCache = responseCacheColumns(input.responseCache, cost);
  const labels = await labelsOrNone(input.principal, input.request ?? input.principal.trace?.request);
  const holds = input.principal.trace?.holds ?? [];
  const counters = {
    requests: 1,
    errors: failed,
    rateLimited: limited,
    latencyMs: input.latencyMs,
    promptTokens: prompt,
    completionTokens: completion,
    cacheReadTokens: cache.read,
    cacheWriteTokens: cache.written,
    cost,
    purchaseCost,
    cacheSavings,
  };
  const meteringWrites = async (tx: Tx): Promise<void> => {
    await rollups.addUsageDaily(tx, slice, { ...counters, ...responseCache });
    for (const label of labels) {
      await rollups.addUsageLabelDaily(tx, { ...slice, label: label.key, value: label.value }, counters);
    }
    if (prompt || completion || cost) {
      await tx.orm.public.SpendEvent.create({
        keyId,
        teamId,
        orgId,
        projectId,
        memberId,
        userId,
        model,
        deployment: input.deployment?.id ?? "",
        tag: input.tag ?? "",
        promptTokens: prompt,
        completionTokens: completion,
        cost: String(cost),
      });
    }
    if (cost) {
      const spend = { spend: cost };
      if (keyId) await atomic.increment(tx, "VirtualKey", { id: keyId }, spend);
      if (userId) await atomic.increment(tx, "User", { id: userId }, spend);
      if (memberId) await atomic.increment(tx, "Member", { id: memberId }, spend);
      if (teamId) await atomic.increment(tx, "Team", { id: teamId }, spend);
      if (orgId) await atomic.increment(tx, "Organization", { id: orgId }, spend);
      if (projectId) await atomic.increment(tx, "Project", { id: projectId }, spend);
    }
    if (holds.length) await settleHolds(tx, holds);
  };
  try {
    await commitMetering(meteringWrites);
  } catch (err) {
    await releaseHolds(holds).catch((releaseErr) => logger.warn("billing.hold_release_failed", errorFields(releaseErr)));
    throw err;
  } finally {
    if (holds.length && input.principal.trace) {
      input.principal.trace.holds = (input.principal.trace.holds ?? []).filter((id) => !holds.includes(id));
    }
  }
  notifyLive("usage");
  const tokens = prompt + completion;
  const owner = ownerId(input.principal);
  if (tokens && owner) {
    await incrementRateWindow(owner, 0, tokens);
    if (teamId) await incrementRateWindow(`team:${teamId}`, 0, tokens);
  }

  await writeRequestLog({
    principal: input.principal,
    model,
    requestedModel,
    deployment: input.deployment,
    status: input.status,
    outcome: input.outcome,
    latencyMs: input.latencyMs,
    tag: input.tag ?? "",
    labels,
    promptTokens: prompt,
    completionTokens: completion,
    cacheReadTokens: cache.read,
    cacheWriteTokens: cache.written,
    cost,
    stream: input.stream,
    request: input.request,
    response: input.response,
    error: input.error,
    ...(media ? { media } : {}),
  });
  await markUsed(input.principal, input.deployment);
  return cost;
}

function mediaCapture(charge: MediaCharge, amounts: Pick<MediaCapture, "purchase" | "listed" | "markupPercent" | "cost">): MediaCapture {
  return {
    modality: charge.modality,
    operation: charge.operation,
    source: charge.source,
    estimated: charge.estimated,
    currency: "USD",
    lines: charge.lines,
    ...amounts,
  };
}

export async function recordUsageOrLog(input: Parameters<typeof recordUsage>[0]): Promise<void> {
  try {
    await recordUsage(input);
  } catch (err) {
    logger.error("billing.record_failed", {
      model: input.model,
      status: input.status,
      outcome: input.outcome,
      keyId: input.principal.key?.token_id ?? "",
      ...errorFields(err),
    });
  }
}

function detail(rec: Record<string, unknown>, key: string, field: string): number {
  const value = rec[key];
  return value && typeof value === "object" ? tokenCount((value as Record<string, unknown>)[field]) : 0;
}

function label(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
}

function reportedCost(rec: Record<string, unknown>): number | undefined {
  if (typeof rec.cost !== "number" || !Number.isFinite(rec.cost) || rec.cost < 0) return undefined;
  return rec.cost + detail(rec, "cost_details", "upstream_inference_cost");
}

export function embeddingTokenUsage(json: unknown, input: unknown): Partial<TokenUsage> {
  const rec = json && typeof json === "object" ? (json as Record<string, unknown>) : {};
  const usage = usageFromUnknown(rec.usage, json);
  if (usage.prompt_tokens) return usage;
  const prompt = embeddingInputTokens(input);
  return { ...usage, prompt_tokens: prompt, completion_tokens: 0, total_tokens: prompt };
}

export function usageFromUnknown(value: unknown, envelope?: unknown): Partial<TokenUsage> {
  if (!value || typeof value !== "object") return {};
  const rec = value as Record<string, unknown>;
  const top = envelope && typeof envelope === "object" ? (envelope as Record<string, unknown>) : {};
  const prompt = tokenCount(rec.prompt_tokens ?? rec.input_tokens);
  const completion = tokenCount(rec.completion_tokens ?? rec.output_tokens);
  const cached =
    tokenCount(rec.cache_read_input_tokens) ||
    detail(rec, "prompt_tokens_details", "cached_tokens") ||
    detail(rec, "input_tokens_details", "cached_tokens") ||
    tokenCount(rec.cached_tokens);
  const created = tokenCount(rec.cache_creation_input_tokens);
  const createdLong = Math.min(created, detail(rec, "cache_creation", "ephemeral_1h_input_tokens"));
  const reasoning = detail(rec, "completion_tokens_details", "reasoning_tokens") || detail(rec, "output_tokens_details", "reasoning_tokens");
  const hidden = tokenCount(rec.total_tokens) - prompt - completion;
  const unbilledReasoning = hidden > 0 && hidden !== cached && (!reasoning || hidden === reasoning) ? hidden : 0;
  const output = completion + unbilledReasoning;
  const tier = label(rec.service_tier) ?? label(top.service_tier);
  const speed = label(rec.speed);
  const geo = label(rec.inference_geo);
  const cost = reportedCost(rec);
  const searches = detail(rec, "server_tool_use", "web_search_requests");
  return {
    prompt_tokens: prompt,
    completion_tokens: output,
    total_tokens: prompt + output,
    cache_read_input_tokens: cached || undefined,
    cache_creation_input_tokens: created || undefined,
    cache_creation_1h_input_tokens: createdLong || undefined,
    ...(tier ? { service_tier: tier } : {}),
    ...(speed ? { speed } : {}),
    ...(geo ? { inference_geo: geo } : {}),
    ...(searches ? { web_search_requests: searches } : {}),
    ...(cost === undefined ? {} : { cost }),
  };
}
