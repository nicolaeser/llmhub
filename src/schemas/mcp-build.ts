import { z } from "zod";
import { MAX_HOSTED_TOOLS, MCP_ACTIONS, builderDraftSchema } from "@/schemas/mcp";

const buildId = z.string().trim().min(1).max(64);
const toolNames = z.array(z.string().trim().min(1).max(64)).min(1).max(MAX_HOSTED_TOOLS);
const toolActions = z.record(z.string().max(64), z.enum(MCP_ACTIONS)).default({});

export const buildStartSchema = builderDraftSchema.extend({
  serverId: z.string().trim().min(1).max(64).nullable().default(null),
});

export const buildRefSchema = z.object({ id: buildId }).strict();

export const buildReuseSchema = z
  .object({
    serverId: z.string().trim().min(1).max(64),
    template: builderDraftSchema.shape.template,
    instruction: builderDraftSchema.shape.instruction,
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
