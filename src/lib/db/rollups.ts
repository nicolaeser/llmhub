import { param } from "@prisma/orm-postgres/relational-core/expression";
import type { Queryable } from "@/lib/db/prisma";
import type { Numeric } from "@/lib/db/sql";

export type UsageSlice = {
  day: string;
  keyId: string;
  teamId: string;
  orgId: string;
  projectId: string;
  memberId: string;
  userId: string;
  model: string;
};

export type UsageCounters = {
  requests: number;
  errors: number;
  rateLimited: number;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: Numeric;
  purchaseCost: Numeric;
  cacheSavings: Numeric;
};

export type ResponseCacheCounters = {
  responseCacheHits: number;
  responseCacheSemanticHits: number;
  responseCacheMisses: number;
  responseCacheSavedTokens: number;
  responseCacheSavedCost: Numeric;
  responseCacheLookupCost: Numeric;
};

type RawStatement = { affectedCount(): { build(): unknown } };
type RawTag = (strings: TemplateStringsArray, ...values: unknown[]) => RawStatement;

const date = (value: string) => param(value, { codecId: "pg/date-string@1" });
const int = (value: number) => Math.trunc(value);
const big = (value: number) => param(BigInt(Math.trunc(value)), { codecId: "pg/int8@1" });
const decimal = (value: Numeric) => param(String(value), { codecId: "pg/numeric@1" });

function raw(q: Queryable): RawTag {
  return (q.raw as unknown as { sql: RawTag }).sql;
}

async function run(q: Queryable, statement: RawStatement): Promise<void> {
  await (q as unknown as { execute(plan: unknown): Promise<unknown> }).execute(statement.affectedCount().build());
}

export async function addUsageDaily(q: Queryable, slice: UsageSlice, usage: UsageCounters & ResponseCacheCounters): Promise<void> {
  await run(
    q,
    raw(q)`
      INSERT INTO "UsageDaily" (
        "day", "keyId", "teamId", "orgId", "projectId", "memberId", "userId", "model",
        "requests", "errors", "rateLimited", "latencyMs", "promptTokens", "completionTokens",
        "cacheReadTokens", "cacheWriteTokens", "cost", "purchaseCost", "cacheSavings",
        "responseCacheHits", "responseCacheSemanticHits", "responseCacheMisses",
        "responseCacheSavedTokens", "responseCacheSavedCost", "responseCacheLookupCost"
      ) VALUES (
        ${date(slice.day)}, ${slice.keyId}, ${slice.teamId}, ${slice.orgId}, ${slice.projectId}, ${slice.memberId}, ${slice.userId}, ${slice.model},
        ${int(usage.requests)}, ${int(usage.errors)}, ${int(usage.rateLimited)}, ${big(usage.latencyMs)}, ${big(usage.promptTokens)}, ${big(usage.completionTokens)},
        ${big(usage.cacheReadTokens)}, ${big(usage.cacheWriteTokens)}, ${decimal(usage.cost)}, ${decimal(usage.purchaseCost)}, ${decimal(usage.cacheSavings)},
        ${int(usage.responseCacheHits)}, ${int(usage.responseCacheSemanticHits)}, ${int(usage.responseCacheMisses)},
        ${big(usage.responseCacheSavedTokens)}, ${decimal(usage.responseCacheSavedCost)}, ${decimal(usage.responseCacheLookupCost)}
      )
      ON CONFLICT ("day", "keyId", "teamId", "orgId", "projectId", "memberId", "userId", "model") DO UPDATE SET
        "requests" = "UsageDaily"."requests" + EXCLUDED."requests",
        "errors" = "UsageDaily"."errors" + EXCLUDED."errors",
        "rateLimited" = "UsageDaily"."rateLimited" + EXCLUDED."rateLimited",
        "latencyMs" = "UsageDaily"."latencyMs" + EXCLUDED."latencyMs",
        "promptTokens" = "UsageDaily"."promptTokens" + EXCLUDED."promptTokens",
        "completionTokens" = "UsageDaily"."completionTokens" + EXCLUDED."completionTokens",
        "cacheReadTokens" = "UsageDaily"."cacheReadTokens" + EXCLUDED."cacheReadTokens",
        "cacheWriteTokens" = "UsageDaily"."cacheWriteTokens" + EXCLUDED."cacheWriteTokens",
        "cost" = "UsageDaily"."cost" + EXCLUDED."cost",
        "purchaseCost" = "UsageDaily"."purchaseCost" + EXCLUDED."purchaseCost",
        "cacheSavings" = "UsageDaily"."cacheSavings" + EXCLUDED."cacheSavings",
        "responseCacheHits" = "UsageDaily"."responseCacheHits" + EXCLUDED."responseCacheHits",
        "responseCacheSemanticHits" = "UsageDaily"."responseCacheSemanticHits" + EXCLUDED."responseCacheSemanticHits",
        "responseCacheMisses" = "UsageDaily"."responseCacheMisses" + EXCLUDED."responseCacheMisses",
        "responseCacheSavedTokens" = "UsageDaily"."responseCacheSavedTokens" + EXCLUDED."responseCacheSavedTokens",
        "responseCacheSavedCost" = "UsageDaily"."responseCacheSavedCost" + EXCLUDED."responseCacheSavedCost",
        "responseCacheLookupCost" = "UsageDaily"."responseCacheLookupCost" + EXCLUDED."responseCacheLookupCost"
    `,
  );
}

export async function addUsageLabelDaily(q: Queryable, slice: UsageSlice & { label: string; value: string }, usage: UsageCounters): Promise<void> {
  await run(
    q,
    raw(q)`
      INSERT INTO "UsageLabelDaily" (
        "day", "label", "value", "keyId", "teamId", "orgId", "projectId", "memberId", "userId", "model",
        "requests", "errors", "rateLimited", "latencyMs", "promptTokens", "completionTokens",
        "cacheReadTokens", "cacheWriteTokens", "cost", "purchaseCost", "cacheSavings"
      ) VALUES (
        ${date(slice.day)}, ${slice.label}, ${slice.value}, ${slice.keyId}, ${slice.teamId}, ${slice.orgId}, ${slice.projectId}, ${slice.memberId}, ${slice.userId}, ${slice.model},
        ${int(usage.requests)}, ${int(usage.errors)}, ${int(usage.rateLimited)}, ${big(usage.latencyMs)}, ${big(usage.promptTokens)}, ${big(usage.completionTokens)},
        ${big(usage.cacheReadTokens)}, ${big(usage.cacheWriteTokens)}, ${decimal(usage.cost)}, ${decimal(usage.purchaseCost)}, ${decimal(usage.cacheSavings)}
      )
      ON CONFLICT ("day", "label", "value", "keyId", "teamId", "orgId", "projectId", "memberId", "userId", "model") DO UPDATE SET
        "requests" = "UsageLabelDaily"."requests" + EXCLUDED."requests",
        "errors" = "UsageLabelDaily"."errors" + EXCLUDED."errors",
        "rateLimited" = "UsageLabelDaily"."rateLimited" + EXCLUDED."rateLimited",
        "latencyMs" = "UsageLabelDaily"."latencyMs" + EXCLUDED."latencyMs",
        "promptTokens" = "UsageLabelDaily"."promptTokens" + EXCLUDED."promptTokens",
        "completionTokens" = "UsageLabelDaily"."completionTokens" + EXCLUDED."completionTokens",
        "cacheReadTokens" = "UsageLabelDaily"."cacheReadTokens" + EXCLUDED."cacheReadTokens",
        "cacheWriteTokens" = "UsageLabelDaily"."cacheWriteTokens" + EXCLUDED."cacheWriteTokens",
        "cost" = "UsageLabelDaily"."cost" + EXCLUDED."cost",
        "purchaseCost" = "UsageLabelDaily"."purchaseCost" + EXCLUDED."purchaseCost",
        "cacheSavings" = "UsageLabelDaily"."cacheSavings" + EXCLUDED."cacheSavings"
    `,
  );
}

export const rollups = { addUsageDaily, addUsageLabelDaily };
