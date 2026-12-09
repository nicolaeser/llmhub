import type {
  McpCredentialFallback,
  McpCredentialMode,
  McpInstallationStatusView,
  McpReadiness,
  McpReadinessState,
  McpServerInput,
  McpServerView,
  McpToolAction,
  McpToolActions,
  McpToolSpec,
} from "@/types/mcp";

export const SERVER_FILTERS = ["all", "connected", "attention", "disabled"] as const;

export type ServerFilter = (typeof SERVER_FILTERS)[number];

export type PersonalState = "connected" | "more_access" | "expired" | "required";

export type ServerHealth = "connected" | "active" | "error" | "disabled" | "unchecked" | "signin";

export type StatusTone = "success" | "warning" | "danger" | "default";

export type RowStatus =
  | { kind: "health"; value: ServerHealth; tone: StatusTone }
  | { kind: "readiness"; value: McpReadinessState; tone: StatusTone }
  | { kind: "pending" };

export type SignInKind = "oauth" | "static";

export type NextStep =
  | { kind: "enable" }
  | { kind: "shared_signin"; again: "false" | "true" | "more" }
  | { kind: "recheck" }
  | { kind: "setup_companies" }
  | { kind: "company_setup"; orgId: string; auth: SignInKind }
  | { kind: "personal"; auth: SignInKind; again: boolean }
  | { kind: "ask"; who: "admin" | "company_admin" }
  | { kind: "connect_client" }
  | { kind: "none" };

export type StepRole = { manage: boolean; installs: boolean; companyId: string | null };

export type CompanyState = "missing" | "paused" | "signin" | "expired" | "error" | "connected" | "unchecked";

export type ModeChoice = { credentialMode: McpCredentialMode; credentialFallback: McpCredentialFallback };

export type ToolRow = {
  name: string;
  title: string;
  description: string;
  enabled: boolean;
  action: McpToolAction | undefined;
  hint: McpToolAction | undefined;
  own: McpToolAction | undefined;
};

export const HEALTH_TONE: Record<ServerHealth, StatusTone> = {
  connected: "success",
  active: "success",
  error: "danger",
  disabled: "default",
  unchecked: "default",
  signin: "warning",
};

export const READINESS_TONE: Record<McpReadinessState, StatusTone> = {
  ready: "success",
  not_available: "default",
  needs_my_credential: "warning",
  person_only: "warning",
  needs_company_credential: "warning",
  needs_shared_signin: "warning",
  needs_scope: "warning",
  no_tools: "default",
};

export const COMPANY_TONE: Record<CompanyState, StatusTone> = {
  missing: "warning",
  paused: "default",
  signin: "warning",
  expired: "danger",
  error: "danger",
  connected: "success",
  unchecked: "default",
};

export const PERSONAL_TONE: Record<PersonalState, StatusTone> = {
  connected: "success",
  more_access: "warning",
  expired: "danger",
  required: "warning",
};

export function serverFilterOf(value: string | null | undefined): ServerFilter {
  return SERVER_FILTERS.find((filter) => filter === value) ?? "all";
}

export function matchesFilter(server: Pick<McpServerView, "enabled">, status: RowStatus, filter: ServerFilter): boolean {
  if (filter === "disabled") return !server.enabled;
  if (filter === "all") return true;
  if (status.kind === "pending") return false;
  if (filter === "connected") return status.tone === "success";
  return status.tone === "warning" || status.tone === "danger";
}

export function matchesQuery(server: McpServerView, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [server.name, server.description, server.url].some((value) => value.toLowerCase().includes(needle));
}

export function enabledTools(server: Pick<McpServerView, "tools" | "toolsRestricted" | "allowedTools">): number {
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

export function localKind(server: Pick<McpServerView, "kind">): boolean {
  return server.kind === "media" || server.kind === "knowledge";
}

export function usesSharedCredential(server: Pick<McpServerView, "credentialMode" | "credentialFallback">): boolean {
  return server.credentialMode === "shared" || (server.credentialMode === "person" && server.credentialFallback === "shared");
}

export function usesCompanyCredential(server: Pick<McpServerView, "credentialMode" | "credentialFallback">): boolean {
  return server.credentialMode === "company" || (server.credentialMode === "person" && server.credentialFallback === "company");
}

export function browserSignIn(server: Pick<McpServerView, "kind" | "authType" | "oauthGrant">): boolean {
  return server.kind === "remote" && server.authType === "oauth" && server.oauthGrant === "authorization_code";
}

export function sharedSignIn(server: McpServerView): boolean {
  return browserSignIn(server) && usesSharedCredential(server);
}

export function signInKindOf(server: Pick<McpServerView, "kind" | "authType" | "oauthGrant">): SignInKind {
  return browserSignIn(server) ? "oauth" : "static";
}

export function healthOf(server: McpServerView): ServerHealth {
  if (!server.enabled) return "disabled";
  if (localKind(server)) return "active";
  if (sharedSignIn(server) && server.oauth?.status !== "active") return "signin";
  if (server.lastError) return server.lastError === "MCP_AUTH_REQUIRED" && usesSharedCredential(server) ? "signin" : "error";
  return server.refreshedAt ? "connected" : "unchecked";
}

export function rowStatusOf(server: McpServerView, readiness: McpReadiness | null | undefined, manages: boolean): RowStatus {
  if (manages) {
    const value = healthOf(server);
    return { kind: "health", value, tone: HEALTH_TONE[value] };
  }
  if (!readiness) return { kind: "pending" };
  return { kind: "readiness", value: readiness.state, tone: READINESS_TONE[readiness.state] };
}

export function nextStepOf(server: McpServerView, readiness: McpReadiness | null | undefined, role: StepRole): NextStep {
  if (!server.enabled) return role.manage ? { kind: "enable" } : { kind: "none" };
  if (role.manage && sharedSignIn(server)) {
    if (server.oauth?.status !== "active") return { kind: "shared_signin", again: server.oauth ? "true" : "false" };
    if (server.oauth.needsScope) return { kind: "shared_signin", again: "more" };
  }
  if (role.manage && !localKind(server) && healthOf(server) === "error") return { kind: "recheck" };
  if (role.installs && role.companyId && server.template && !localKind(server) && !companyConnected(server, role.companyId)) {
    return { kind: "company_setup", orgId: role.companyId, auth: signInKindOf(server) };
  }
  if (readiness?.nextAction.kind === "connect_personal") {
    return { kind: "personal", auth: readiness.server?.signIn ?? signInKindOf(server), again: readiness.state === "needs_scope" };
  }
  if (role.manage && server.credentialMode === "company" && connectedOrgsOf(server).length === 0) return { kind: "setup_companies" };
  if (readiness?.state === "ready") return { kind: "connect_client" };
  if (!role.manage && readiness) {
    if (readiness.nextAction.kind === "ask_admin") return { kind: "ask", who: "admin" };
    if (readiness.nextAction.kind === "ask_company_admin") return { kind: "ask", who: "company_admin" };
  }
  return { kind: "none" };
}

export function companyStateOf(installation: McpInstallationStatusView | null | undefined): CompanyState {
  if (!installation) return "missing";
  if (!installation.enabled) return "paused";
  if (installation.authType === "oauth") {
    if (!installation.oauth) return "signin";
    if (installation.oauth.status !== "active") return "expired";
  } else if (installation.authType !== "none" && !installation.hasSecret) {
    return "missing";
  }
  if (installation.lastError) return "error";
  return installation.checkedAt ? "connected" : "unchecked";
}

export function companyRuleOf(server: McpServerView, orgId: string) {
  return server.assignments.find((rule) => rule.scope === "org" && rule.id === orgId) ?? null;
}

export function modeChoiceOf(server: Pick<McpServerView, "credentialMode" | "credentialFallback">): ModeChoice {
  return {
    credentialMode: server.credentialMode,
    credentialFallback: server.credentialMode === "person" ? server.credentialFallback : "none",
  };
}

export function sameMode(a: ModeChoice, b: ModeChoice): boolean {
  return a.credentialMode === b.credentialMode && a.credentialFallback === b.credentialFallback;
}

export function toolRowsOf(tools: readonly McpToolSpec[], off: ReadonlySet<string>, actions: McpToolActions): ToolRow[] {
  return tools.map((tool) => {
    const own = actions[tool.name];
    return {
      name: tool.name,
      title: tool.title,
      description: tool.description,
      enabled: !off.has(tool.name),
      action: own ?? tool.action,
      hint: tool.hint,
      own,
    };
  });
}

export function disabledToolsOf(server: Pick<McpServerView, "tools" | "toolsRestricted" | "allowedTools">): string[] {
  if (!server.toolsRestricted) return [];
  return server.tools.filter((tool) => !server.allowedTools.includes(tool.name)).map((tool) => tool.name);
}

export function allowlistOf(tools: readonly McpToolSpec[], off: ReadonlySet<string>): { toolsRestricted: boolean; allowedTools: string[] } {
  const restricted = tools.some((tool) => off.has(tool.name));
  return { toolsRestricted: restricted, allowedTools: restricted ? tools.filter((tool) => !off.has(tool.name)).map((tool) => tool.name) : [] };
}

export function sameActions(a: McpToolActions, b: McpToolActions): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

export function toolMatches(row: Pick<ToolRow, "name" | "title" | "description">, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [row.name, row.title, row.description].some((value) => value.toLowerCase().includes(needle));
}

export function serverInputOf(server: McpServerView, patch: Partial<McpServerInput> = {}): McpServerInput & { id: string } {
  return {
    id: server.id,
    name: server.name,
    description: server.description,
    url: server.url,
    authType: server.authType,
    authHeader: server.authHeader,
    secret: "",
    clearSecret: false,
    oauthGrant: server.oauthGrant,
    oauthClientId: server.oauthClientId,
    oauthScopes: server.oauthScopes,
    internal: server.internal,
    enabled: server.enabled,
    credentialMode: server.credentialMode,
    credentialFallback: server.credentialMode === "person" ? server.credentialFallback : "none",
    toolsRestricted: server.toolsRestricted,
    allowedTools: server.allowedTools,
    ...patch,
  };
}
