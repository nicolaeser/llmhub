import type { JsonMap } from "@/types/gateway";
import type { McpBuilderComplete } from "@/types/mcp";
import type { McpBuildBudget, McpBuildUsage } from "@/types/mcp-build";

export const CHARS_PER_TOKEN = 4;

export class BuildBudgetError extends Error {
  constructor() {
    super("MCP_BUILDER_BUDGET");
  }
}

export function isBudgetError(err: unknown): err is BuildBudgetError {
  return err instanceof BuildBudgetError;
}

export function emptyUsage(): McpBuildUsage {
  return { modelCalls: 0, inputTokens: 0, outputTokens: 0, exhausted: false };
}

export function estimateInputTokens(messages: readonly JsonMap[], tools: readonly JsonMap[] | null): number {
  const chars = JSON.stringify(messages).length + (tools ? JSON.stringify(tools).length : 0);
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

export function budgetLeft(budget: McpBuildBudget, usage: McpBuildUsage, estimate = 0): boolean {
  return usage.modelCalls < budget.modelCalls && usage.inputTokens + estimate <= budget.inputTokens;
}

export function budgetedComplete(complete: McpBuilderComplete, budget: McpBuildBudget, usage: McpBuildUsage): McpBuilderComplete {
  return async (messages, tools, options) => {
    const estimate = estimateInputTokens(messages, tools);
    if (usage.exhausted || !budgetLeft(budget, usage, estimate)) {
      usage.exhausted = true;
      throw new BuildBudgetError();
    }
    usage.modelCalls += 1;
    const turn = await complete(messages, tools, options);
    usage.inputTokens += turn.usage?.inputTokens || estimate;
    usage.outputTokens += turn.usage?.outputTokens ?? 0;
    return turn;
  };
}
