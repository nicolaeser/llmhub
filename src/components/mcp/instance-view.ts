import { offersDefaultInstance } from "@/lib/mcp/default-instance";
import { instanceSlugFrom, instanceSlugValid, MCP_RESERVED_INSTANCE_SLUGS, uniqueInstanceSlug } from "@/lib/mcp/instance-slug";
import type {
  McpCredentialFallback,
  McpCredentialMode,
  McpInstallationStatusView,
  McpInstanceCount,
  McpInstanceList,
  McpInstanceTestResult,
  McpInstanceView,
  McpServerKind,
} from "@/types/mcp";

export type InstanceState = "paused" | "signin" | "expired" | "error" | "connected" | "unchecked";

export type InstanceTone = "success" | "warning" | "danger" | "default";

export type InstanceCredentialRole = "own" | "fallback" | "personal";

export type InstancePersonalState = "connected" | "more_access" | "expired" | "required";

export type SlugProblem = "empty" | "reserved" | "invalid" | "taken";

export type InstanceScopeOption = { key: string; orgId: string | null; label: string };

type ServerMode = { credentialMode: McpCredentialMode; credentialFallback: McpCredentialFallback };

type ServerShape = ServerMode & { kind: McpServerKind };

const PLATFORM_SCOPE_KEY = "platform";

export const INSTANCE_TONE: Record<InstanceState, InstanceTone> = {
  paused: "default",
  signin: "warning",
  expired: "warning",
  error: "danger",
  connected: "success",
  unchecked: "default",
};

export const INSTANCE_PERSONAL_TONE: Record<InstancePersonalState, InstanceTone> = {
  connected: "success",
  more_access: "warning",
  expired: "danger",
  required: "warning",
};

export function instancesSupported(server: Pick<ServerShape, "kind">): boolean {
  return server.kind === "remote" || server.kind === "hosted";
}

export function instanceTestable(server: Pick<ServerShape, "kind">): boolean {
  return instancesSupported(server);
}

export function companyInstancesAllowed(server: ServerMode): boolean {
  return server.credentialMode === "company" || (server.credentialMode === "person" && server.credentialFallback === "company");
}

export function instanceOAuthOffered(server: { kind: McpServerKind; authType: string; oauthGrant: string }): boolean {
  return server.kind === "remote" && server.authType === "oauth" && server.oauthGrant === "authorization_code";
}

export function instanceCredentialRole(server: ServerMode, orgId: string | null): InstanceCredentialRole {
  if (server.credentialMode !== "person") return "own";
  if (orgId) return server.credentialFallback === "company" ? "fallback" : "personal";
  return server.credentialFallback === "shared" ? "fallback" : "personal";
}

export function instanceStateOf(instance: Pick<McpInstanceView, "enabled" | "authType" | "oauth" | "lastError" | "checkedAt">): InstanceState {
  if (!instance.enabled) return "paused";
  if (instance.authType === "oauth") {
    if (!instance.oauth) return "signin";
    if (instance.oauth.status !== "active") return "expired";
  }
  if (instance.lastError) return "error";
  return instance.checkedAt ? "connected" : "unchecked";
}

export function instancePersonalStateOf(instance: Pick<McpInstanceView, "myCredential">): InstancePersonalState {
  const mine = instance.myCredential;
  if (!mine || !mine.enabled) return "required";
  if (mine.authType === "oauth") {
    if (!mine.oauth) return "required";
    if (mine.oauth.status !== "active") return "expired";
    return mine.oauth.needsScope ? "more_access" : "connected";
  }
  return mine.authType === "none" || mine.hasSecret ? "connected" : "required";
}

export function scopeKeyOf(orgId: string | null): string {
  return orgId ? `org:${orgId}` : PLATFORM_SCOPE_KEY;
}

export function editableScopes(
  server: ServerMode,
  list: Pick<McpInstanceList, "canManagePlatform" | "companyIds">,
  companies: readonly { id: string; alias: string }[],
  platformLabel: string,
): InstanceScopeOption[] {
  const options: InstanceScopeOption[] = [];
  if (list.canManagePlatform) options.push({ key: PLATFORM_SCOPE_KEY, orgId: null, label: platformLabel });
  if (!companyInstancesAllowed(server)) return options;
  for (const company of companies) {
    if (list.companyIds === "all" || list.companyIds.includes(company.id)) {
      options.push({ key: scopeKeyOf(company.id), orgId: company.id, label: company.alias });
    }
  }
  return options;
}

export function slugProblem(slug: string, taken: Iterable<string>): SlugProblem | null {
  const value = slug.trim();
  if (!value) return "empty";
  if (MCP_RESERVED_INSTANCE_SLUGS.includes(value)) return "reserved";
  if (!instanceSlugValid(value)) return "invalid";
  return new Set(taken).has(value) ? "taken" : null;
}

export function suggestedSlug(name: string, taken: Iterable<string>): string {
  return name.trim() ? uniqueInstanceSlug(instanceSlugFrom(name), taken) : "";
}

export function instanceUrlValid(url: string): boolean {
  const value = url.trim();
  if (!value) return true;
  if (!/^https?:\/\//i.test(value) || !URL.canParse(value)) return false;
  return Boolean(new URL(value).hostname);
}

export function sortedInstances<T extends Pick<McpInstanceView, "orgId" | "orgLabel" | "name" | "slug">>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => {
    if (Boolean(a.orgId) !== Boolean(b.orgId)) return a.orgId ? 1 : -1;
    const company = a.orgLabel.localeCompare(b.orgLabel);
    if (company) return company;
    return a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug);
  });
}

export function withInstance(rows: readonly McpInstanceView[], next: McpInstanceView): McpInstanceView[] {
  return rows.some((row) => row.id === next.id) ? rows.map((row) => (row.id === next.id ? next : row)) : [...rows, next];
}

export function withoutInstance(rows: readonly McpInstanceView[], id: string): McpInstanceView[] {
  return rows.filter((row) => row.id !== id);
}

export function withTest(instance: McpInstanceView, test: Pick<McpInstanceTestResult, "connected" | "error" | "checkedAt">): McpInstanceView {
  return { ...instance, lastError: test.connected ? "" : test.error, checkedAt: test.checkedAt };
}

export function countOf(rows: readonly Pick<McpInstanceView, "enabled" | "lastError">[]): McpInstanceCount {
  const enabled = rows.filter((row) => row.enabled);
  return { total: rows.length, enabled: enabled.length, failing: enabled.filter((row) => Boolean(row.lastError)).length };
}

export function chooseInstancePerCall(count: Pick<McpInstanceCount, "enabled">, hasDefault: boolean): boolean {
  return count.enabled + (hasDefault ? 1 : 0) > 1;
}

export function serverHasDefault(server: ServerMode & { url: string; kind: McpServerKind }): boolean {
  return instancesSupported(server) && Boolean(server.url) && offersDefaultInstance(server.credentialMode, server.credentialFallback);
}

export type CompanyConnection = "connected" | "paused" | "missing";

export function installationOf(instance: McpInstanceView): McpInstallationStatusView | null {
  if (!instance.orgId) return null;
  return {
    id: instance.id,
    orgId: instance.orgId,
    orgLabel: instance.orgLabel,
    enabled: instance.enabled,
    baseUrl: instance.baseUrl,
    authType: instance.authType,
    authHeader: instance.authHeader,
    hasSecret: instance.hasSecret,
    oauth: instance.oauth,
    lastError: instance.lastError,
    checkedAt: instance.checkedAt,
  };
}

export function withCompanyInstances<T extends { installations: McpInstallationStatusView[] }>(
  server: T,
  orgId: string,
  instances: readonly McpInstanceView[],
): T {
  const own = instances
    .filter((row) => row.orgId === orgId)
    .map(installationOf)
    .filter((row) => row !== null);
  return { ...server, installations: [...server.installations.filter((row) => row.orgId !== orgId), ...own] };
}

function usable(row: Pick<McpInstallationStatusView, "enabled" | "authType" | "oauth" | "hasSecret">): boolean {
  if (!row.enabled) return false;
  if (row.authType === "oauth") return row.oauth?.status === "active";
  return row.authType === "none" || row.hasSecret;
}

export function companyConnectionOf(installations: readonly McpInstallationStatusView[], orgId: string): CompanyConnection {
  const own = installations.filter((row) => row.orgId === orgId);
  if (own.some(usable)) return "connected";
  return own.length && own.every((row) => !row.enabled) ? "paused" : "missing";
}
