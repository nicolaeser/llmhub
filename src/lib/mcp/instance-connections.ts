import "server-only";
import type { McpConnection } from "@/types/mcp";

export const MAX_REMEMBERED_INSTANCES = 2_000;

const STATE_KEY = Symbol.for("llmhub.mcp.instance-connections");

function store(): Map<string, McpConnection> {
  const g = globalThis as unknown as Record<symbol, Map<string, McpConnection>>;
  g[STATE_KEY] ??= new Map();
  return g[STATE_KEY];
}

function keyOf(instanceId: string, url: string): string {
  return `${instanceId}\u0000${url}`;
}

export function rememberedInstanceConnection(instanceId: string, url: string): McpConnection | null {
  return store().get(keyOf(instanceId, url)) ?? null;
}

export function rememberInstanceConnection(instanceId: string, url: string, connection: McpConnection): void {
  if (!connection.protocolVersion) return;
  const known = store();
  const key = keyOf(instanceId, url);
  known.delete(key);
  known.set(key, { transport: connection.transport, protocolVersion: connection.protocolVersion });
  while (known.size > MAX_REMEMBERED_INSTANCES) {
    const oldest = known.keys().next().value;
    if (oldest === undefined) break;
    known.delete(oldest);
  }
}

export function forgetInstanceConnections(): void {
  store().clear();
}
