import type { McpTokenTarget } from "@/types/mcp";

export function tokenTargetKey(target: McpTokenTarget): string {
  return target.kind === "self" ? "self" : `${target.kind}:${target.id}`;
}
