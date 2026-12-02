import type { KeyKind } from "@/types/keys";

const KEY_KINDS = ["api", "mcp", "oauth"] as const satisfies readonly KeyKind[];

export const MCP_TOKEN_PREFIX = "sk-mcp-";

export const API_KEY_PREFIX = "sk-hub-";

function isKeyKind(value: unknown): value is KeyKind {
  return typeof value === "string" && (KEY_KINDS as readonly string[]).includes(value);
}

export function keyKindOf(value: string | null | undefined): KeyKind {
  return isKeyKind(value) ? value : "mcp";
}

export function mcpOnlyKind(kind: KeyKind): boolean {
  return kind !== "api";
}
