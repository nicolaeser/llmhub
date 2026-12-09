import { MCP_RULE_ACCESS } from "@/schemas/mcp";
import type { McpRuleAccess, McpTokenStatus, McpTokenView } from "@/types/mcp";
import type { OAuthGrantView } from "@/types/oauth";

export type ClientKind = "token" | "oauth";

export type ClientFilter = ClientKind | "all";

export const CLIENT_FILTERS = ["all", "token", "oauth"] as const satisfies readonly ClientFilter[];

export type ClientEndpoint = { id: string; kind: "server" | "kb" | "kbAll" | "system" | "removed"; name: string };

export type ClientLevel = McpRuleAccess | "mixed" | null;

export type ClientRow = {
  key: string;
  id: string;
  kind: ClientKind;
  name: string;
  detail: string;
  own: boolean;
  owner: { kind: "self" | "user" | "member" | "project"; name: string };
  approvedBy: string;
  endpoints: ClientEndpoint[];
  level: ClientLevel;
  system: number;
  lastUsedAt: string;
  expiresAt: string;
  createdAt: string;
  status: McpTokenStatus;
  verified: boolean;
};

function ruleAccess(value: string): McpRuleAccess {
  return MCP_RULE_ACCESS.find((level) => level === value) ?? "inherit";
}

export function levelOf(accesses: readonly McpRuleAccess[]): ClientLevel {
  if (!accesses.length) return null;
  const first = accesses[0]!;
  return accesses.every((access) => access === first) ? first : "mixed";
}

export function tokenRow(token: McpTokenView): ClientRow {
  return {
    key: `token:${token.id}`,
    id: token.id,
    kind: "token",
    name: token.name,
    detail: `${token.prefix}…`,
    own: token.owner.kind === "self",
    owner: { kind: token.owner.kind, name: token.owner.label },
    approvedBy: "",
    endpoints: [
      ...token.servers.map((server) => ({
        id: `server:${server.serverId}`,
        kind: server.name ? ("server" as const) : ("removed" as const),
        name: server.name,
      })),
      ...token.knowledgeBases.map((base) => ({ id: `kb:${base.id}`, kind: "kb" as const, name: base.name || base.id })),
      ...(token.systemPermissions.length ? [{ id: "system", kind: "system" as const, name: "" }] : []),
    ],
    level: levelOf(token.servers.map((server) => server.access)),
    system: token.systemPermissions.length,
    lastUsedAt: token.lastUsedAt,
    expiresAt: token.expiresAt,
    createdAt: token.createdAt,
    status: token.status,
    verified: true,
  };
}

function grantEndpoint(grant: OAuthGrantView): ClientEndpoint[] {
  const endpoint = grant.endpoint;
  if (!endpoint) return [{ id: "removed", kind: "removed", name: "" }];
  if (endpoint.kind === "system") return [{ id: "system", kind: "system", name: "" }];
  if (endpoint.kind === "kb") {
    if (!endpoint.storeId) return [{ id: "kb", kind: "kbAll", name: "" }];
    const base = grant.knowledgeBases.find((item) => item.id === endpoint.storeId);
    return [{ id: `kb:${endpoint.storeId}`, kind: "kb", name: base?.name || endpoint.storeId }];
  }
  const server = grant.servers.find((item) => item.id === endpoint.serverId);
  return [{ id: `server:${endpoint.serverId}`, kind: server?.name ? "server" : "removed", name: server?.name ?? "" }];
}

export function grantRow(grant: OAuthGrantView): ClientRow {
  return {
    key: `oauth:${grant.id}`,
    id: grant.id,
    kind: "oauth",
    name: grant.clientName,
    detail: grant.clientId,
    own: grant.own,
    owner: { kind: grant.targetKind === "self" ? (grant.own ? "self" : "user") : grant.targetKind, name: grant.targetName },
    approvedBy: grant.own ? "" : grant.userName,
    endpoints: grantEndpoint(grant),
    level: levelOf(grant.servers.map((server) => ruleAccess(server.access))),
    system: 0,
    lastUsedAt: grant.lastUsedAt,
    expiresAt: grant.expiresAt,
    createdAt: grant.createdAt,
    status: "active",
    verified: grant.clientVerified,
  };
}

export function clientRows(tokens: readonly McpTokenView[], grants: readonly OAuthGrantView[]): ClientRow[] {
  return [...tokens.map(tokenRow), ...grants.map(grantRow)].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function matchesClient(row: ClientRow, filter: ClientFilter, query: string): boolean {
  if (filter !== "all" && row.kind !== filter) return false;
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [row.name, row.detail, row.owner.name, row.approvedBy, ...row.endpoints.map((endpoint) => endpoint.name)].some((value) =>
    value.toLowerCase().includes(needle),
  );
}
