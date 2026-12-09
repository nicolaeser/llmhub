import {
  MCP_ENDPOINT_PATH,
  MCP_KB_PATH,
  MCP_RESERVED_SEGMENTS,
  MCP_SYSTEM_PATH,
  MCP_TRANSPORT_SEGMENTS,
  mcpEndpointPath,
  sameMcpScope,
} from "@/lib/mcp/endpoint-paths";
import { MCP_SCOPE, PROTECTED_RESOURCE_WELL_KNOWN } from "@/lib/oauth/constants";
import type { McpEndpointScope } from "@/types/mcp";

const ENDPOINT_ID = /^[A-Za-z0-9_-]{1,64}$/;

const TRANSPORT_SEGMENTS = new Set(MCP_TRANSPORT_SEGMENTS);

function decodeSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function issuerOf(appUrl: string): string {
  return URL.canParse(appUrl) ? new URL(appUrl).origin : "";
}

function restOf(pathname: string, root: string): string[] | null {
  if (pathname !== root && !pathname.startsWith(`${root}/`)) return null;
  return pathname.slice(root.length).split("/").filter(Boolean);
}

function idSegment(raw: string): string | null {
  const id = decodeSegment(raw);
  return id && ENDPOINT_ID.test(id) ? id : null;
}

function transportTail(segments: string[]): boolean {
  return segments.length <= 1 && segments.every((segment) => TRANSPORT_SEGMENTS.has(segment));
}

export function endpointScopeOfPath(pathname: string): McpEndpointScope | null {
  const system = restOf(pathname, MCP_SYSTEM_PATH);
  if (system) return transportTail(system) ? { kind: "system" } : null;
  const kb = restOf(pathname, MCP_KB_PATH);
  if (kb) {
    const [first, ...tail] = kb;
    if (!first || transportTail(kb)) return { kind: "kb" };
    const storeId = transportTail(tail) ? idSegment(first) : null;
    return storeId ? { kind: "kb", storeId } : null;
  }
  const servers = restOf(pathname, MCP_ENDPOINT_PATH);
  if (!servers) return null;
  const [first, ...tail] = servers;
  if (!first || MCP_RESERVED_SEGMENTS.includes(first)) return null;
  const serverId = idSegment(first);
  if (!serverId) return null;
  if (transportTail(tail)) return { kind: "server", serverId };
  const [second, ...rest] = tail;
  const instance = second && !TRANSPORT_SEGMENTS.has(second) && transportTail(rest) ? idSegment(second) : null;
  return instance ? { kind: "server", serverId, instance } : null;
}

export function resourceOfScope(issuer: string, scope: McpEndpointScope): string {
  return `${issuer}${mcpEndpointPath(scope)}`;
}

export function resourceMetadataUrl(issuer: string, scope: McpEndpointScope): string {
  return `${issuer}${PROTECTED_RESOURCE_WELL_KNOWN}${mcpEndpointPath(scope)}`;
}

export type ParsedResource = { resource: string; scope: McpEndpointScope };

export function parseResource(raw: string, issuer: string): ParsedResource | null {
  const text = raw.trim();
  if (!text || text.length > 2048 || !URL.canParse(text) || !URL.canParse(issuer)) return null;
  const url = new URL(text);
  if (url.hash || text.includes("#") || url.search || url.username || url.password) return null;
  if (url.origin !== new URL(issuer).origin) return null;
  const path = url.pathname.replace(/\/+$/, "");
  const scope = endpointScopeOfPath(path);
  if (!scope || mcpEndpointPath(scope) !== path) return null;
  return { resource: resourceOfScope(issuer, scope), scope };
}

export function audienceCovers(resource: string, issuer: string, pathname: string): boolean {
  const granted = parseResource(resource, issuer);
  const requested = endpointScopeOfPath(pathname);
  return Boolean(granted && requested && sameMcpScope(granted.scope, requested));
}

export function bearerChallenge(issuer: string, scope: McpEndpointScope, error?: { code: string; description: string }): string {
  const parts = [`resource_metadata="${resourceMetadataUrl(issuer, scope)}"`, `scope="${MCP_SCOPE}"`];
  if (error) parts.push(`error="${error.code}"`, `error_description="${error.description.replace(/["\\]/g, "")}"`);
  return `Bearer ${parts.join(", ")}`;
}
