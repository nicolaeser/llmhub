import "server-only";
import { gateRequest } from "@/lib/gateway/access/gate";
import { gatewayRoute } from "@/lib/gateway/endpoints/pipeline";
import { markUsed } from "@/lib/gateway/billing/last-used";
import {
  acceptsEventStream,
  INVALID_REQUEST,
  mcpChannelKey,
  methodNotAllowed,
  rpcFailure,
  serveMcpPost,
  sessionOf,
  SESSION_NOT_FOUND,
  type McpEndpointTools,
  type McpTransportOptions,
} from "@/lib/mcp/endpoint";
import { isModernVersion } from "@/lib/mcp/client";
import { openListenStream } from "@/lib/mcp/endpoint-listen";
import { channelSubscriptions, endMcpSession } from "@/lib/mcp/endpoint-session";
import { mcpSseOwner, openMcpSseStream, postMcpSseMessage } from "@/lib/mcp/endpoint-sse";
import { MCP_ENDPOINT_PATH, mcpEndpointPath } from "@/lib/mcp/endpoint-paths";
import { listMcpEndpoints, scopedMcpTools } from "@/lib/mcp/hub";
import { readinessHint, serverReadiness } from "@/lib/mcp/readiness";
import { chainOf } from "@/lib/mcp/resolve";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { withMcpChallenge } from "@/lib/oauth/challenge";
import type { Principal } from "@/types/gateway";
import type { McpEndpointScope } from "@/types/mcp";

type RouteParams = Record<string, string | string[] | undefined>;

type RouteContext = { params: Promise<RouteParams | undefined> };

type ScopeOf = (params: RouteParams) => McpEndpointScope;

export type McpToolsResolver = (principal: Principal, scope: McpEndpointScope) => Promise<McpEndpointTools | null>;

async function scopeFrom(scopeOf: ScopeOf, ctx?: RouteContext): Promise<McpEndpointScope> {
  return scopeOf((ctx ? await ctx.params : undefined) ?? {});
}

const KB_SCOPE: McpEndpointScope = { kind: "kb" };

const SYSTEM_SCOPE: McpEndpointScope = { kind: "system" };

export const MCP_SERVER_REQUIRED =
  "This hub serves one MCP endpoint per server. List yours with GET /api/v1/mcp (API key or MCP access token), or copy them from Developer, Connect a tool, then connect to /api/v1/mcp/<server>.";

function param(params: RouteParams, name: string): string {
  const value = params[name];
  return typeof value === "string" ? value : "";
}

export function serverScope(params: RouteParams): McpEndpointScope {
  const instance = param(params, "instance");
  return instance ? { kind: "server", serverId: param(params, "serverId"), instance } : { kind: "server", serverId: param(params, "serverId") };
}

export function kbScope(params: RouteParams): McpEndpointScope {
  const storeId = param(params, "storeId");
  return storeId ? { kind: "kb", storeId } : KB_SCOPE;
}

export function systemScope(): McpEndpointScope {
  return SYSTEM_SCOPE;
}

async function unavailableHint(principal: Principal, scope: McpEndpointScope): Promise<string> {
  if (scope.kind !== "server" || !scope.serverId) return "";
  try {
    return readinessHint(await serverReadiness(chainOf(principal), scope.serverId, scope.instance));
  } catch (err) {
    logger.warn("mcp.readiness_failed", { serverId: scope.serverId, ...errorFields(err) });
    return "";
  }
}

async function endpointMissing(principal: Principal, scope: McpEndpointScope): Promise<Response> {
  const hint = await unavailableHint(principal, scope);
  const message = scope.kind === "kb" ? "Unknown knowledge base" : hint || `Unknown MCP server. ${MCP_SERVER_REQUIRED}`;
  return Response.json(rpcFailure(null, INVALID_REQUEST, message, { discovery: MCP_ENDPOINT_PATH }), { status: 404 });
}

function serverRequired(): Response {
  return Response.json(rpcFailure(null, INVALID_REQUEST, MCP_SERVER_REQUIRED, { discovery: MCP_ENDPOINT_PATH }), { status: 404 });
}

function gated(req: Request, handle: (principal: Principal) => Promise<Response>): Promise<Response> {
  return gatewayRoute(async (request) => {
    const principal = await gateRequest(request);
    void markUsed(principal, null);
    return handle(principal);
  })(req);
}

export async function serveMcpRoute(
  req: Request,
  scope: McpEndpointScope,
  handle: (principal: Principal) => Promise<Response>,
): Promise<Response> {
  return withMcpChallenge(req, await gated(req, handle), scope);
}

function streamableClient(req: Request): boolean {
  return req.headers.has("mcp-protocol-version") || req.headers.has("mcp-session-id");
}

async function openSse(req: Request, principal: Principal, scope: McpEndpointScope, toolsOf: McpToolsResolver): Promise<Response> {
  if (!(await toolsOf(principal, scope))) return endpointMissing(principal, scope);
  return openMcpSseStream(mcpSseOwner(principal), req.signal, scope, () => toolsOf(principal, scope));
}

function transportOf(principal: Principal, scope: McpEndpointScope, toolsOf: McpToolsResolver): McpTransportOptions {
  return { owner: mcpSseOwner(principal), scopePath: mcpEndpointPath(scope), reload: () => toolsOf(principal, scope) };
}

function sessionMissing(): Response {
  return Response.json(rpcFailure(null, SESSION_NOT_FOUND, "Session not found"), { status: 404 });
}

async function openNotificationStream(req: Request, principal: Principal, scope: McpEndpointScope, toolsOf: McpToolsResolver): Promise<Response> {
  const version = req.headers.get("mcp-protocol-version") ?? "";
  if ((version && isModernVersion(version)) || !acceptsEventStream(req)) return methodNotAllowed("POST, DELETE");
  const transport = transportOf(principal, scope, toolsOf);
  const session = sessionOf(req, transport);
  if (session === "missing") return sessionMissing();
  if (!(await toolsOf(principal, scope))) return endpointMissing(principal, scope);
  const channel = session?.id ?? mcpChannelKey(transport.owner, transport.scopePath);
  return openListenStream({
    signal: req.signal,
    owner: transport.owner,
    reload: transport.reload,
    filter: () => ({
      toolsListChanged: true,
      promptsListChanged: true,
      resourcesListChanged: true,
      resourceSubscriptions: channelSubscriptions(channel),
    }),
  });
}

function endSession(req: Request, principal: Principal, scope: McpEndpointScope, toolsOf: McpToolsResolver): Response {
  const version = req.headers.get("mcp-protocol-version") ?? "";
  if (version && isModernVersion(version)) return methodNotAllowed();
  const session = sessionOf(req, transportOf(principal, scope, toolsOf));
  if (session === "missing") return sessionMissing();
  if (!session) return Response.json(rpcFailure(null, INVALID_REQUEST, "Missing Mcp-Session-Id header"), { status: 400 });
  endMcpSession(session.id);
  return new Response(null, { status: 204 });
}

export function mcpEndpointRoutes(scopeOf: ScopeOf, toolsOf: McpToolsResolver = scopedMcpTools) {
  return {
    async POST(req: Request, ctx?: RouteContext): Promise<Response> {
      const scope = await scopeFrom(scopeOf, ctx);
      return serveMcpRoute(req, scope, async (principal) => {
        const tools = await toolsOf(principal, scope);
        return tools ? serveMcpPost(req, tools, transportOf(principal, scope, toolsOf)) : endpointMissing(principal, scope);
      });
    },
    async GET(req: Request, ctx?: RouteContext): Promise<Response> {
      const scope = await scopeFrom(scopeOf, ctx);
      return serveMcpRoute(req, scope, async (principal) => {
        if (streamableClient(req)) return openNotificationStream(req, principal, scope, toolsOf);
        if (!acceptsEventStream(req)) return methodNotAllowed();
        return openSse(req, principal, scope, toolsOf);
      });
    },
    async DELETE(req: Request, ctx?: RouteContext): Promise<Response> {
      const scope = await scopeFrom(scopeOf, ctx);
      return serveMcpRoute(req, scope, async (principal) => endSession(req, principal, scope, toolsOf));
    },
  };
}

export function mcpSseRoutes(scopeOf: ScopeOf, toolsOf: McpToolsResolver = scopedMcpTools) {
  return {
    async GET(req: Request, ctx?: RouteContext): Promise<Response> {
      const scope = await scopeFrom(scopeOf, ctx);
      return serveMcpRoute(req, scope, async (principal) => {
        if (!acceptsEventStream(req)) return methodNotAllowed();
        return openSse(req, principal, scope, toolsOf);
      });
    },
  };
}

export function mcpMessagesRoutes(scopeOf: ScopeOf, toolsOf: McpToolsResolver = scopedMcpTools) {
  return {
    async POST(req: Request, ctx?: RouteContext): Promise<Response> {
      const scope = await scopeFrom(scopeOf, ctx);
      return serveMcpRoute(req, scope, (principal) =>
        postMcpSseMessage(req, mcpSseOwner(principal), scope, (seen) => toolsOf(principal, seen)),
      );
    },
  };
}

export function mcpDiscoveryRoutes() {
  return {
    async POST(req: Request): Promise<Response> {
      return gated(req, async () => serverRequired());
    },
    async GET(req: Request): Promise<Response> {
      return gated(req, async (principal) => (acceptsEventStream(req) ? serverRequired() : Response.json(await listMcpEndpoints(principal))));
    },
  };
}
