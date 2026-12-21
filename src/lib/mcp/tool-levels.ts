import { levelIncludes } from "@/lib/mcp/resolve";
import type { McpAccessLevel, McpGrantLevel, McpReadinessGrant, McpToolSpec } from "@/types/mcp";

export const GRANT_LEVELS = ["read", "write", "all"] as const satisfies readonly McpGrantLevel[];

export function levelOfTools(tools: readonly Pick<McpToolSpec, "action">[]): McpAccessLevel {
  if (tools.some((tool) => !tool.action || tool.action === "delete")) return "all";
  return tools.some((tool) => tool.action === "write") ? "write" : "read";
}

export function lowestUsefulLevel(tools: readonly Pick<McpToolSpec, "action">[]): McpAccessLevel {
  if (tools.some((tool) => tool.action === "read")) return "read";
  return tools.some((tool) => tool.action === "write") ? "write" : "all";
}

export function grantOf(tools: readonly McpToolSpec[]): McpReadinessGrant {
  const toolsAt = Object.fromEntries(GRANT_LEVELS.map((level) => [level, tools.filter((tool) => levelIncludes(level, tool)).length])) as Record<
    McpGrantLevel,
    number
  >;
  return { maxAccess: levelOfTools(tools), usefulFrom: lowestUsefulLevel(tools), toolCount: tools.length, toolsAt };
}
