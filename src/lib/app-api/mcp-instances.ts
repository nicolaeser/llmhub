import "server-only";
import { AuthError } from "@/lib/auth/errors";
import { env } from "@/lib/env";
import { mcpInstanceEndpointPath, mcpServerEndpointPath } from "@/lib/mcp/endpoint-paths";
import { McpError } from "@/lib/mcp/errors";
import { createMcpInstance, listMcpInstances, updateMcpInstance } from "@/lib/mcp/instances";
import { redirectAllowed } from "@/lib/mcp/oauth";
import { loadCompanyMcpServers, loadMcpServerList } from "@/lib/mcp/servers";
import type { McpInstanceSaved, McpInstanceTarget, McpInstanceView } from "@/types/mcp";

function hubUrl(path: string): string {
  return `${env.NEXT_PUBLIC_APP_URL.replace(/\/+$/, "")}${path}`;
}

function withServerEndpoint<T extends { id: string }>(server: T): T & { endpointUrl: string } {
  return { ...server, endpointUrl: hubUrl(mcpServerEndpointPath(server.id)) };
}

function withInstanceEndpoint(instance: McpInstanceView): McpInstanceView & { endpointUrl: string } {
  return { ...instance, endpointUrl: hubUrl(mcpInstanceEndpointPath(instance.serverId, instance.slug)) };
}

function withSavedEndpoint(saved: McpInstanceSaved) {
  return { ...saved, instance: withInstanceEndpoint(saved.instance) };
}

export async function appMcpServerList() {
  const list = await loadMcpServerList();
  return { ...list, servers: list.servers.map(withServerEndpoint) };
}

export async function appCompanyMcpServers(orgId: string) {
  const list = await loadCompanyMcpServers(orgId);
  return { ...list, servers: list.servers.map(withServerEndpoint) };
}

export async function appMcpInstances(raw: { serverId: string; orgId?: string }) {
  const list = await listMcpInstances(raw);
  return { ...list, instances: list.instances.map(withInstanceEndpoint) };
}

export async function appCreateMcpInstance(raw: Record<string, unknown>) {
  return withSavedEndpoint(await createMcpInstance(raw));
}

export async function appUpdateMcpInstance(raw: Record<string, unknown>) {
  return withSavedEndpoint(await updateMcpInstance(raw));
}

export async function instanceOAuthHandoff(target: McpInstanceTarget): Promise<{ url: string }> {
  const list = await listMcpInstances({ serverId: target.serverId });
  const instance = list.instances.find((row) => row.id === target.instanceId);
  if (!instance) throw new Error("NOT_FOUND");
  if (!instance.canEdit) throw new AuthError("FORBIDDEN");
  if (instance.authType !== "oauth") throw new Error("VALIDATION");
  if (!redirectAllowed()) throw new McpError("MCP_OAUTH_APP_URL");
  const url = new URL(`/mcp/${encodeURIComponent(list.serverId)}`, env.NEXT_PUBLIC_APP_URL);
  url.searchParams.set("tab", "instances");
  url.searchParams.set("instance", instance.id);
  return { url: url.toString() };
}
