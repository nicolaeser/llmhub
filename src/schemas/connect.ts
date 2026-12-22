import { z } from "zod";
import { CONNECT_MAX_CEILING, CONNECT_MIN_CEILING, isConnectToken } from "@/lib/connect/protocol";
import { MAX_BUDGET_AMOUNT } from "@/lib/utils/budget";

export const CONNECT_LABEL_MAX = 80;
export const CONNECT_MAX_SHARED_ACCOUNTS = 100;
export const CONNECT_MAX_STATE_ACCOUNTS = 100;
export const CONNECT_MAX_STATE_MODELS = 500;
export const CONNECT_MODEL_ID_MAX = 300;
export const CONNECT_MAX_STATE_WINDOWS = 200;

const idSchema = z.string().trim().min(1).max(64);
const labelSchema = z.string().trim().min(1).max(CONNECT_LABEL_MAX);
const ceilingSchema = z.number().int().min(CONNECT_MIN_CEILING).max(CONNECT_MAX_CEILING);
const accountIdsSchema = z.array(idSchema).min(1).max(CONNECT_MAX_SHARED_ACCOUNTS);

export const CONNECT_BUDGET_PERIODS = ["daily", "weekly", "monthly"] as const;
export const CONNECT_MAX_RPM = 1_000_000;

const budgetSchema = z.number().finite().min(0).max(MAX_BUDGET_AMOUNT);
const budgetPeriodSchema = z.enum(CONNECT_BUDGET_PERIODS);
const rpmSchema = z.number().int().min(0).max(CONNECT_MAX_RPM);

export const connectShareCreateSchema = z.object({
  label: labelSchema,
  accountIds: accountIdsSchema,
  usageCeiling: ceilingSchema.default(CONNECT_MAX_CEILING),
  allowApi: z.boolean().default(false),
  budget: budgetSchema.default(0),
  budgetPeriod: budgetPeriodSchema.default("monthly"),
  rpm: rpmSchema.default(0),
  logContent: z.boolean().default(false),
  inspectPii: z.boolean().default(true),
  code: z.string().trim().min(1).max(64),
});

export const connectShareUpdateSchema = z.object({
  id: idSchema,
  label: labelSchema,
  accountIds: z.array(idSchema).max(CONNECT_MAX_SHARED_ACCOUNTS),
  usageCeiling: ceilingSchema,
  enabled: z.boolean(),
  allowApi: z.boolean().optional(),
  budget: budgetSchema.optional(),
  budgetPeriod: budgetPeriodSchema.optional(),
  rpm: rpmSchema.optional(),
  logContent: z.boolean().optional(),
  inspectPii: z.boolean().optional(),
  code: z.string().trim().max(64).optional(),
});

export const connectShareTokenSchema = z.object({ id: idSchema, code: z.string().trim().min(1).max(64) });

export const connectJoinSchema = z.object({
  invite: z.string().trim().min(1).max(4096),
  label: z.string().trim().max(CONNECT_LABEL_MAX).default(""),
  internal: z.boolean().default(false),
  requireNoLogging: z.boolean().default(false),
  requireNoPii: z.boolean().default(false),
});

export const connectLinkUpdateSchema = z.object({ id: idSchema, label: labelSchema });

export const connectLinkLoggingSchema = z
  .object({
    id: idSchema,
    requireNoLogging: z.boolean().optional(),
    requireNoPii: z.boolean().optional(),
  })
  .refine((data) => data.requireNoLogging !== undefined || data.requireNoPii !== undefined);

export const CONNECT_STATS_RANGES = [7, 30, 90] as const;

export const connectStatsSchema = z.object({ days: z.literal(CONNECT_STATS_RANGES).default(30) });

const text = (max: number) => z.string().max(max);
const count = z.number().finite().min(0);

const windowSchema = z.object({
  key: text(200).optional(),
  scope: text(200),
  exactScope: z.boolean().optional(),
  accountBucket: text(200).optional(),
  label: text(200).optional(),
  usedPercent: z.number().finite(),
  windowSeconds: count,
  resetsAt: text(64).nullable(),
  limitReached: z.boolean(),
  usedPercentOfWeekly: z.number().finite().optional(),
  allowancePercentOfWeekly: z.number().finite().optional(),
});

const limitsSchema = z.object({
  plan: text(200),
  windows: z.array(windowSchema).max(CONNECT_MAX_STATE_WINDOWS),
  fetchedAt: text(64),
  observedAt: text(64).optional(),
});

const modelSchema = z.object({
  id: z.string().min(1).max(CONNECT_MODEL_ID_MAX),
  name: text(300),
  ownedBy: text(200),
  contextLength: count,
  costInputPer1k: count,
  costOutputPer1k: count,
  priceSource: text(40),
  systemOne: z.object({ releaseDate: text(64), text: z.boolean() }).optional(),
  serviceTiers: z.array(text(80)).max(20).optional(),
  accessPrograms: z.array(text(80)).max(20).optional(),
  variants: z.array(text(80)).max(40).optional(),
  generation: z
    .object({
      maxOutputTokens: z.number().int().positive().optional(),
      thinkingLevel: z.number().int().positive().optional(),
      thinkingBudget: z.number().int().positive().optional(),
    })
    .optional(),
});

const stateAccountSchema = z.object({
  id: idSchema,
  kind: text(40),
  account: text(320),
  plan: text(200),
  status: z.enum(["active", "paused", "expired"]),
  limits: limitsSchema.nullable(),
  models: z.array(modelSchema).max(CONNECT_MAX_STATE_MODELS),
});

export const connectStateSchema = z.object({
  protocol: z.number().int().min(1),
  hub: z.object({ name: text(253), version: text(40) }),
  share: z.object({
    id: idSchema,
    enabled: z.boolean(),
    usageCeiling: z.number().int().min(1).max(CONNECT_MAX_CEILING),
  }),
  logging: z.object({ content: z.boolean(), pii: z.boolean().optional() }).optional(),
  accounts: z.array(stateAccountSchema).max(CONNECT_MAX_STATE_ACCOUNTS),
  at: text(64),
});

export const connectClaimSchema = z.object({
  protocol: z.number().int().min(1),
  secret: z.string().refine(isConnectToken),
});
