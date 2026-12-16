import type { McpCredentialFallback, McpCredentialMode } from "@/types/mcp";

export function offersDefaultInstance(mode: McpCredentialMode, fallback: McpCredentialFallback): boolean {
  return mode === "shared" || (mode === "person" && fallback !== "company");
}
