import type { McpServerView } from "@/types/mcp";

export const SERVER_FILTERS = ["all", "connected", "attention", "disabled"] as const;

export type ServerFilter = (typeof SERVER_FILTERS)[number];

export type PersonalState = "connected" | "more_access" | "expired" | "required";

export function serverFilterOf(value: string | null | undefined): ServerFilter {
  return SERVER_FILTERS.find((filter) => filter === value) ?? "all";
}

export function inFilter(server: McpServerView, filter: ServerFilter): boolean {
  if (filter === "connected") return server.status === "connected";
  if (filter === "attention") return server.status === "error" || server.status === "signin";
  if (filter === "disabled") return !server.enabled;
  return true;
}

export function matchesQuery(server: McpServerView, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [server.name, server.description, server.url].some((value) => value.toLowerCase().includes(needle));
}

export function enabledTools(server: McpServerView): number {
  if (!server.toolsRestricted) return server.tools.length;
  return server.tools.filter((tool) => server.allowedTools.includes(tool.name)).length;
}

export function accessOf(server: McpServerView): { first: string; allowed: number; limits: number } {
  const allowed = server.assignments.filter((rule) => rule.access !== "inherit" && rule.access !== "none");
  return {
    first: allowed[0]?.label ?? "",
    allowed: allowed.length,
    limits: server.assignments.length - allowed.length,
  };
}

export function connectedOrgsOf(server: McpServerView): string[] {
  return server.installations
    .filter((row) =>
      row.enabled && (row.authType === "oauth" ? row.oauth?.status === "active" : row.authType === "none" || row.hasSecret),
    )
    .map((row) => row.orgId);
}

export function companyConnected(server: McpServerView, companyId: string | null): boolean {
  return Boolean(companyId && connectedOrgsOf(server).includes(companyId));
}

export function personalStateOf(server: McpServerView): PersonalState | null {
  if (server.credentialMode !== "person") return null;
  const cred = server.myCredential;
  if (!cred || !cred.enabled) return "required";
  if (cred.authType === "oauth") {
    if (!cred.oauth) return "required";
    if (cred.oauth.status !== "active") return "expired";
    return cred.oauth.needsScope ? "more_access" : "connected";
  }
  return cred.authType === "none" || cred.hasSecret ? "connected" : "required";
}
