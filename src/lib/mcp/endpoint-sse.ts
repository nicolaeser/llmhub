import "server-only";
import { randomUUID } from "node:crypto";
import { GateError } from "@/lib/gateway/errors";
import {
  answerLegacyBatch,
  INVALID_REQUEST,
  McpEndpointError,
  negotiatedVersion,
  readMcpMessage,
  rpcFailure,
  type McpEndpointTools,
} from "@/lib/mcp/endpoint";
import { watchMcpLists } from "@/lib/mcp/endpoint-listen";
import { channelSubscriptions, sessionCapabilities } from "@/lib/mcp/endpoint-session";
import { mcpMessagesPath, sameMcpScope } from "@/lib/mcp/endpoint-paths";
import { holdLiveStream } from "@/lib/updates/live";
import type { JsonMap, Principal } from "@/types/gateway";
import type { McpEndpointScope } from "@/types/mcp";

export const MCP_SSE_HEARTBEAT_MS = 15_000;
export const MCP_SSE_SESSIONS_PER_CALLER = 16;
export const MCP_SSE_SESSIONS_TOTAL = 1_000;

const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  "X-Accel-Buffering": "no",
};

type SseSession = {
  owner: string;
  scope: McpEndpointScope;
  version: string;
  capabilities: JsonMap;
  send(message: JsonMap): boolean;
};

const holder = globalThis as typeof globalThis & { __llmhubMcpSse?: Map<string, SseSession> };

function sessions(): Map<string, SseSession> {
  holder.__llmhubMcpSse ??= new Map();
  return holder.__llmhubMcpSse;
}

export function mcpSseOwner(principal: Principal): string {
  return principal.key ? `key:${principal.key.token_id}` : `actor:${principal.actor}`;
}

function openSessions(owner: string): number {
  let count = 0;
  for (const session of sessions().values()) if (session.owner === owner) count += 1;
  return count;
}

export function openMcpSseStream(
  owner: string,
  signal: AbortSignal,
  scope: McpEndpointScope,
  reload?: () => Promise<McpEndpointTools | null>,
): Response {
  const registry = sessions();
  if (registry.size >= MCP_SSE_SESSIONS_TOTAL || openSessions(owner) >= MCP_SSE_SESSIONS_PER_CALLER) {
    throw new GateError(429, "concurrency_limit_exceeded", "too many open MCP SSE connections for this key");
  }
  const id = randomUUID();
  const encoder = new TextEncoder();
  let finish = () => undefined as void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      const write = (text: string): boolean => {
        if (!open) return false;
        try {
          controller.enqueue(encoder.encode(text));
          return true;
        } catch {
          finish();
          return false;
        }
      };
      const heartbeat = setInterval(() => write(": ping\n\n"), MCP_SSE_HEARTBEAT_MS);
      heartbeat.unref?.();
      let release = () => undefined as void;
      const stopped = new AbortController();
      finish = () => {
        if (!open) return;
        open = false;
        clearInterval(heartbeat);
        stopped.abort();
        registry.delete(id);
        release();
        signal.removeEventListener("abort", finish);
        try {
          controller.close();
        } catch {
          return;
        }
      };
      const send = (message: JsonMap) => write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
      registry.set(id, { owner, scope, version: "", capabilities: {}, send });
      write(`event: endpoint\ndata: ${mcpMessagesPath(scope)}?sessionId=${id}\n\n`);
      if (reload) {
        watchMcpLists({
          signal: stopped.signal,
          reload,
          filter: () => ({
            toolsListChanged: true,
            promptsListChanged: true,
            resourcesListChanged: true,
            resourceSubscriptions: channelSubscriptions(sseChannel(id)),
          }),
          notify: (method, params) => send({ jsonrpc: "2.0", method, params }),
          close: () => finish(),
        });
      }
      signal.addEventListener("abort", finish, { once: true });
      release = holdLiveStream(finish);
      if (signal.aborted) finish();
    },
    cancel() {
      finish();
    },
  });
  return new Response(stream, { headers: SSE_HEADERS });
}

function sseChannel(id: string): string {
  return `sse:${id}`;
}

function rememberInitialize(session: SseSession, raw: unknown): void {
  const messages = Array.isArray(raw) ? raw : [raw];
  for (const item of messages) {
    const message = item && typeof item === "object" ? (item as JsonMap) : null;
    if (message?.method !== "initialize" || message.id === undefined) continue;
    const params = message.params && typeof message.params === "object" ? (message.params as JsonMap) : {};
    session.version = negotiatedVersion(params.protocolVersion);
    session.capabilities = sessionCapabilities(params.capabilities);
  }
}

function sessionMissing(): Response {
  return Response.json(rpcFailure(null, INVALID_REQUEST, "Unknown or closed MCP SSE session"), { status: 404 });
}

export async function postMcpSseMessage(
  req: Request,
  owner: string,
  scope: McpEndpointScope,
  toolsFor: (scope: McpEndpointScope) => Promise<McpEndpointTools | null>,
): Promise<Response> {
  const sessionId = new URL(req.url).searchParams.get("sessionId") ?? "";
  const session = sessions().get(sessionId);
  if (!session || session.owner !== owner || !sameMcpScope(session.scope, scope)) return sessionMissing();
  let replies: JsonMap[];
  try {
    const tools = await toolsFor(scope);
    if (!tools) return sessionMissing();
    const raw = await readMcpMessage(req);
    rememberInitialize(session, raw);
    replies = await answerLegacyBatch(raw, tools, req.signal, session.version, {
      owner,
      channel: sseChannel(sessionId),
      version: session.version,
      capabilities: session.capabilities,
      emit: session.send,
      streams: true,
    });
  } catch (err) {
    if (!(err instanceof McpEndpointError)) throw err;
    replies = [rpcFailure(null, err.code, err.message)];
  }
  for (const reply of replies) {
    if (!session.send(reply)) return sessionMissing();
  }
  return new Response("Accepted", { status: 202 });
}
