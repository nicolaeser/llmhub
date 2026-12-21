import { API_PREFIX } from "@/lib/gateway/api-paths";
import type { McpEndpointScope } from "@/types/mcp";

export const MCP_ENDPOINT_PATH = `${API_PREFIX}/v1/mcp`;

export const MCP_KB_PATH = `${API_PREFIX}/v1/mcpkb`;

export const MCP_SYSTEM_PATH = `${API_PREFIX}/v1/mcpsys`;

export const MCP_RESERVED_SEGMENTS: readonly string[] = ["sse", "messages", "servers"];

export const MCP_TRANSPORT_SEGMENTS: readonly string[] = ["sse", "messages"];

export function mcpServerEndpointPath(serverId: string): string {
  return `${MCP_ENDPOINT_PATH}/${encodeURIComponent(serverId)}`;
}

export function mcpInstanceEndpointPath(serverId: string, slug: string): string {
  return `${mcpServerEndpointPath(serverId)}/${encodeURIComponent(slug)}`;
}

export function mcpEndpointPath(scope: McpEndpointScope): string {
  if (scope.kind === "server")
    return scope.instance ? mcpInstanceEndpointPath(scope.serverId, scope.instance) : mcpServerEndpointPath(scope.serverId);
  if (scope.kind === "kb") return scope.storeId ? `${MCP_KB_PATH}/${encodeURIComponent(scope.storeId)}` : MCP_KB_PATH;
  return MCP_SYSTEM_PATH;
}

export function mcpMessagesPath(scope: McpEndpointScope): string {
  return `${mcpEndpointPath(scope)}/messages`;
}

export function sameMcpScope(a: McpEndpointScope, b: McpEndpointScope): boolean {
  return mcpEndpointPath(a) === mcpEndpointPath(b);
}
