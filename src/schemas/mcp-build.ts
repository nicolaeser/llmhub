import { z } from "zod";
import { MAX_HOSTED_TOOLS, MCP_ACTIONS, builderDraftSchema } from "@/schemas/mcp";

const buildId = z.string().trim().min(1).max(64);
const toolNames = z.array(z.string().trim().min(1).max(64)).min(1).max(MAX_HOSTED_TOOLS);
const toolActions = z.record(z.string().max(64), z.enum(MCP_ACTIONS)).default({});

export const DEFAULT_BUILD_BUDGET = { modelCalls: 1_500, inputTokens: 25_000_000 } as const;
export const MIN_BUILD_BUDGET = { modelCalls: 1, inputTokens: 10_000 } as const;
export const MAX_BUILD_BUDGET = { modelCalls: 20_000, inputTokens: 500_000_000 } as const;

export const buildBudgetSchema = z
  .object({
    modelCalls: z.number().int().min(MIN_BUILD_BUDGET.modelCalls).max(MAX_BUILD_BUDGET.modelCalls).default(DEFAULT_BUILD_BUDGET.modelCalls),
    inputTokens: z.number().int().min(MIN_BUILD_BUDGET.inputTokens).max(MAX_BUILD_BUDGET.inputTokens).default(DEFAULT_BUILD_BUDGET.inputTokens),
  })
  .strict();

export const DEFAULT_REVIEW_ROUNDS = 3;
export const MIN_REVIEW_ROUNDS = 1;
export const MAX_REVIEW_ROUNDS = 6;

export const buildReviewSchema = z
  .object({
    enabled: z.boolean().default(true),
    rounds: z.number().int().min(MIN_REVIEW_ROUNDS).max(MAX_REVIEW_ROUNDS).default(DEFAULT_REVIEW_ROUNDS),
  })
  .strict();

export const buildStartSchema = builderDraftSchema.extend({
  serverId: z.string().trim().min(1).max(64).nullable().default(null),
  budget: buildBudgetSchema.optional(),
  review: buildReviewSchema.optional(),
});

export const buildRefSchema = z.object({ id: buildId }).strict();

export const buildRetrySchema = z.object({ id: buildId, budget: buildBudgetSchema.optional() }).strict();

export const buildReuseSchema = z
  .object({
    serverId: z.string().trim().min(1).max(64),
    template: builderDraftSchema.shape.template,
    instruction: builderDraftSchema.shape.instruction,
    budget: buildBudgetSchema.optional(),
    review: buildReviewSchema.optional(),
  })
  .strict();

export const buildServerSchema = z.looseObject({
  buildId,
  tools: toolNames,
  actions: toolActions,
});

export const buildExtendSchema = z
  .object({
    buildId,
    tools: toolNames,
    actions: toolActions,
  })
  .strict();
