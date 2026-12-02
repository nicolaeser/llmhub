import { API_PREFIX } from "@/lib/gateway/api-paths";
import type { McpEndpointScope } from "@/types/mcp";

export const MCP_ENDPOINT_PATH = `${API_PREFIX}/v1/mcp`;

export const MCP_KB_PATH = `${API_PREFIX}/v1/mcpkb`;

export const MCP_SYSTEM_PATH = `${API_PREFIX}/v1/mcpsys`;

export const MCP_RESERVED_SEGMENTS: readonly string[] = ["sse", "messages", "servers"];

export function mcpEndpointPath(scope: McpEndpointScope): string {
  if (scope.kind === "server") return `${MCP_ENDPOINT_PATH}/${encodeURIComponent(scope.serverId)}`;
  if (scope.kind === "kb") return scope.storeId ? `${MCP_KB_PATH}/${encodeURIComponent(scope.storeId)}` : MCP_KB_PATH;
  return MCP_SYSTEM_PATH;
}

export function mcpMessagesPath(scope: McpEndpointScope): string {
  return `${mcpEndpointPath(scope)}/messages`;
}

export function sameMcpScope(a: McpEndpointScope, b: McpEndpointScope): boolean {
  return mcpEndpointPath(a) === mcpEndpointPath(b);
}
