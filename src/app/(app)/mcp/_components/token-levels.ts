import { levelRank } from "@/lib/mcp/resolve";
import type { McpAccessLevel, McpGrantLevel } from "@/types/mcp";

export const TOKEN_GRANT_LEVELS = ["read", "write", "all"] as const satisfies readonly McpGrantLevel[];

export function grantLevelsUpTo(ceiling: McpAccessLevel): McpGrantLevel[] {
  return TOKEN_GRANT_LEVELS.filter((level) => levelRank(level) <= levelRank(ceiling));
}

export function pinnedLevel(server: { level: McpAccessLevel; usefulFrom: McpAccessLevel }): McpGrantLevel | null {
  const levels = grantLevelsUpTo(server.level);
  return levels.find((level) => level === server.usefulFrom) ?? levels[0] ?? null;
}
