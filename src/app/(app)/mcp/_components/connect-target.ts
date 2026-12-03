import { mcpEndpointPath } from "@/lib/mcp/endpoint-paths";
import { KB_ENTRY_NAME, kbServerName, SERVER_SLUG_FALLBACK, SYSTEM_ENTRY_NAME, uniqueSlugs } from "@/lib/mcp/server-slug";
import type { McpEndpointScope } from "@/types/mcp";

export const CONNECT_SYSTEM = "mcpsys";

export const CONNECT_KB = "kb";

export const TOKEN_NAME_MAX = 80;

export type ConnectTarget = { kind: "server"; serverId: string } | { kind: "system" } | { kind: "kb"; storeId: string | null };

export type ConnectParams = { connect: string | null; store: string | null };

export function connectTargetOf(connect: string | null | undefined, store: string | null | undefined): ConnectTarget | null {
  const id = connect?.trim();
  if (!id) return null;
  if (id === CONNECT_SYSTEM) return { kind: "system" };
  if (id === CONNECT_KB) return { kind: "kb", storeId: store?.trim() || null };
  return { kind: "server", serverId: id };
}

export function connectParams(target: ConnectTarget | null): ConnectParams {
  if (!target) return { connect: null, store: null };
  if (target.kind === "system") return { connect: CONNECT_SYSTEM, store: null };
  if (target.kind === "kb") return { connect: CONNECT_KB, store: target.storeId };
  return { connect: target.serverId, store: null };
}

export function connectHref(target: ConnectTarget): string {
  const params = connectParams(target);
  const query = new URLSearchParams({ connect: params.connect ?? "" });
  if (params.store) query.set("store", params.store);
  return `/mcp?${query.toString()}`;
}

export function targetScope(target: ConnectTarget): McpEndpointScope {
  if (target.kind === "server") return { kind: "server", serverId: target.serverId };
  if (target.kind === "kb") return target.storeId ? { kind: "kb", storeId: target.storeId } : { kind: "kb" };
  return { kind: "system" };
}

export function targetPath(target: ConnectTarget): string {
  return mcpEndpointPath(targetScope(target));
}

export function serverSlugs(servers: readonly { id: string; name: string }[]): Map<string, string> {
  return uniqueSlugs(
    servers.map((server) => ({ id: server.id, name: server.name })),
    [KB_ENTRY_NAME, SYSTEM_ENTRY_NAME],
  );
}

export function entryNameOf(target: ConnectTarget, names: { slugs: ReadonlyMap<string, string>; storeName: string }): string {
  if (target.kind === "system") return SYSTEM_ENTRY_NAME;
  if (target.kind === "kb") return target.storeId ? kbServerName(names.storeName) : KB_ENTRY_NAME;
  return names.slugs.get(target.serverId) ?? SERVER_SLUG_FALLBACK;
}

export function defaultTokenName(tool: string, title: string): string {
  return `${tool} · ${title}`.slice(0, TOKEN_NAME_MAX).trim();
}

export function tokenPrefix(secret: string): string {
  const trimmed = secret.trim();
  return trimmed.length > 14 ? `${trimmed.slice(0, 10)}…${trimmed.slice(-4)}` : trimmed;
}
