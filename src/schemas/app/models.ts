import { z } from "zod";
import { KNOWN_BILLING_MODES, KNOWN_KINDS, KNOWN_STRATEGIES } from "@/lib/gateway/core";
import { clockMinute, isTimeZone, MAX_PRICE_WINDOWS } from "@/lib/gateway/billing/price-schedule";
import { EXTRA_NAME_MAX, MAX_EXTRA_NAMES } from "@/lib/gateway/catalog/model-names";
import { MODEL_VARIANTS } from "@/lib/gateway/catalog/model-variants";
import { createTemplateSchema, updateTemplateSchema } from "@/schemas/model-templates";
import { bodyOf } from "@/schemas/app/strict";

const id = z.string().trim().min(1).max(64);
const alias = z.string().trim().min(1).max(200);
const money = z.number().min(0).max(1_000_000_000);
const clock = z.string().refine((value) => clockMinute(value) !== null, "expected HH:MM");

const deployment = z
  .object({
    id: id.optional(),
    kind: z.string().refine((value) => KNOWN_KINDS.has(value), "unknown provider kind"),
    baseUrl: z.string().trim().max(2000),
    model: z.string().trim().min(1).max(200),
    weight: z.number().int().min(1).max(1000),
    costInput: money,
    costOutput: money,
    providerId: id.nullable().optional(),
  })
  .strict();

const priceWindow = z.object({ start: clock, end: clock, priceInput: money, priceOutput: money }).strict();

const fields = {
  enabled: z.boolean(),
  vendor: z.string().trim().max(60),
  displayName: z.string().trim().max(120),
  autoRoutes: z.boolean().nullable(),
  variants: z.array(z.enum(MODEL_VARIANTS)).max(MODEL_VARIANTS.length),
  extraNames: z.array(z.string().trim().min(1).max(EXTRA_NAME_MAX)).max(MAX_EXTRA_NAMES),
  hiddenExtraNames: z.array(z.string().trim().min(1).max(EXTRA_NAME_MAX)).max(MAX_EXTRA_NAMES),
  subscriptionDirect: z.boolean(),
  mergeSystemMessages: z.boolean(),
  sessionAffinity: z.boolean(),
  strategy: z.string().refine((value) => KNOWN_STRATEGIES.has(value), "unknown routing strategy"),
  billingMode: z.string().refine((value) => KNOWN_BILLING_MODES.has(value), "unknown billing mode"),
  priceInput: money,
  priceOutput: money,
  priceTimeZone: z.string().trim().max(64).refine(isTimeZone, "unknown IANA time zone"),
  priceWindows: z.array(priceWindow).max(MAX_PRICE_WINDOWS),
  numRetries: z.number().int().min(0).max(10),
  overflowGroup: z.string().trim().max(200),
  fallbackGroups: z.array(alias).max(20),
  deployments: z.array(deployment).max(100),
};

export const modelGroupCreateSchema = z
  .object({
    ...fields,
    alias,
    strategy: fields.strategy.default("least_inflight"),
    numRetries: fields.numRetries.default(0),
    overflowGroup: fields.overflowGroup.default(""),
    fallbackGroups: fields.fallbackGroups.default([]),
  })
  .partial({
    enabled: true,
    vendor: true,
    displayName: true,
    autoRoutes: true,
    variants: true,
    extraNames: true,
    hiddenExtraNames: true,
    subscriptionDirect: true,
    mergeSystemMessages: true,
    sessionAffinity: true,
    billingMode: true,
    priceInput: true,
    priceOutput: true,
    priceTimeZone: true,
    priceWindows: true,
    deployments: true,
  })
  .strict();

export const modelGroupPatchSchema = z
  .object({
    ...fields,
    newAlias: z.string().trim().min(1).max(EXTRA_NAME_MAX),
    keepOldName: z.boolean(),
  })
  .partial()
  .strict();

export const aliasParamsSchema = z
  .object({ alias: z.array(z.string().min(1)).min(1).max(20) })
  .strict()
  .transform(({ alias }) => ({ alias: alias.join("/") }))
  .refine(({ alias }) => alias.length <= 200);

export const catalogGroupPatchSchema = z
  .object({ active: z.boolean().optional(), autoRoutes: z.boolean().nullable().optional() })
  .strict()
  .refine((patch) => patch.active !== undefined || patch.autoRoutes !== undefined, "send active or autoRoutes");

export const catalogEntryPatchSchema = z
  .object({
    providerId: id,
    upstreamId: z.string().trim().min(1).max(300),
    active: z.boolean().optional(),
    groupAlias: alias.optional(),
  })
  .strict()
  .refine((patch) => patch.active !== undefined || patch.groupAlias !== undefined, "send active or groupAlias");

export const templateCreateBodySchema = bodyOf(createTemplateSchema);

export const templateUpdateBodySchema = bodyOf(updateTemplateSchema, ["id"]);
