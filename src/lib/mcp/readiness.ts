import "server-only";
import type { ModelAccessor, ModelCallbackTools } from "@prisma/orm-postgres/orm-client";
import type { Contract } from "@/generated/prisma/contract";
import db from "@/lib/db/prisma";
import { asStringArray } from "@/lib/gateway/core";
import { assignmentViews, mcpAssignmentRules } from "@/lib/mcp/assignments";
import { toolSpecs } from "@/lib/mcp/client";
import { AuthError } from "@/lib/auth/errors";
import { requireActor } from "@/lib/auth/guards";
import { canIssueMcpAccess, selfMcpChain } from "@/lib/mcp/access-tokens";
import { classifyTools, defaultAccessOf, explainAccess, toolActionsOf } from "@/lib/mcp/resolve";
import { opensMcp } from "@/lib/mcp/scope";
import { grantOf } from "@/lib/mcp/tool-levels";
import {
  chainConditions,
  credentialModeOf,
  inChainOf,
  installationOAuthAllowed,
  loadMcpServers,
  personalCredentialWhere,
  serverKindOf,
} from "@/lib/mcp/toolset";
import { mcpReadinessSchema } from "@/schemas/mcp-readiness";
import type {
  McpChain,
  McpEffectiveServer,
  McpReadiness,
  McpReadinessAction,
  McpReadinessServer,
  McpReadinessState,
  McpServerRecord,
} from "@/types/mcp";

type ServerFields = ModelAccessor<Contract, "McpServer", "public">;
type ServerTools = ModelCallbackTools<Contract, "McpServer", "public">;

const NONE: McpReadinessAction = { kind: "none" };

const ASK_ADMIN: McpReadinessAction = { kind: "ask_admin" };

const ASK_COMPANY_ADMIN: McpReadinessAction = { kind: "ask_company_admin" };

export type ReadinessRow = {
  id: string;
  name: string;
  description: string;
  kind: string;
  credentialMode: string;
  authType: string;
  oauthGrant: string;
};

export type ReadinessFacts = {
  granted: McpEffectiveServer | null;
  lacking: boolean;
  toolless: boolean;
  needsScope: boolean;
  hasPersonal?: boolean;
  row: ReadinessRow | null;
};

export function whitelistAllows(chain: Pick<McpChain, "serverIds" | "keyNarrowsOnly">, serverId: string): boolean {
  if (chain.keyNarrowsOnly) return Boolean(chain.serverIds?.includes(serverId));
  return !chain.serverIds?.length || chain.serverIds.includes(serverId);
}

export function personalPossible(chain: Pick<McpChain, "memberId" | "projectId" | "userId">): boolean {
  return Boolean(chain.memberId || (!chain.projectId && chain.userId));
}

function serverOf(row: ReadinessRow): McpReadinessServer {
  return {
    name: row.name,
    description: row.description,
    kind: serverKindOf(row.kind),
    credentialMode: credentialModeOf(row),
    signIn: installationOAuthAllowed(row) ? "oauth" : "static",
  };
}

function scopeAction(row: ReadinessRow, chain: McpChain): McpReadinessAction {
  const mode = credentialModeOf(row);
  if (mode === "person") return chain.userId && !chain.memberId ? { kind: "connect_personal", serverId: row.id } : ASK_COMPANY_ADMIN;
  if (mode === "company") return chain.orgId ? ASK_COMPANY_ADMIN : ASK_ADMIN;
  return ASK_ADMIN;
}

function lackingState(row: ReadinessRow, chain: McpChain): { state: McpReadinessState; nextAction: McpReadinessAction } {
  const mode = credentialModeOf(row);
  if (mode === "person") {
    if (!personalPossible(chain)) return { state: "person_only", nextAction: ASK_ADMIN };
    return { state: "needs_my_credential", nextAction: scopeAction(row, chain) };
  }
  if (mode === "company") return { state: "needs_company_credential", nextAction: chain.orgId ? ASK_COMPANY_ADMIN : ASK_ADMIN };
  return { state: "needs_shared_signin", nextAction: ASK_ADMIN };
}

export function unavailableReadiness(serverId: string): McpReadiness {
  return { serverId, state: "not_available", nextAction: NONE, server: null, grant: null };
}

export function readinessOf(serverId: string, facts: ReadinessFacts, chain: McpChain): McpReadiness {
  const { row } = facts;
  if (!row) return unavailableReadiness(serverId);
  const server = serverOf(row);
  if (facts.granted) {
    const grant = grantOf(facts.granted.tools);
    if (facts.needsScope) return { serverId, state: "needs_scope", nextAction: scopeAction(row, chain), server, grant };
    return { serverId, state: "ready", nextAction: NONE, server, grant };
  }
  if (facts.lacking) return { serverId, ...lackingState(row, chain), server, grant: null };
  if (facts.toolless && credentialModeOf(row) === "person" && !facts.hasPersonal) return { serverId, ...lackingState(row, chain), server, grant: null };
  if (facts.toolless) return { serverId, state: "no_tools", nextAction: ASK_ADMIN, server, grant: null };
  return unavailableReadiness(serverId);
}

const DETAIL_FIELDS = ["id", "name", "description", "kind", "credentialMode", "authType", "oauthGrant"] as const;

async function detailRows(ids: readonly string[]): Promise<Map<string, ReadinessRow>> {
  if (!ids.length) return new Map();
  const rows = await db.orm.public.McpServer.where((server) => server.id.in([...ids]))
    .select(...DETAIL_FIELDS)
    .all();
  return new Map(rows.map((row) => [row.id, row]));
}

function offeredTo(chain: McpChain) {
  const conditions = chainConditions(chain);
  return (server: ServerFields, { fns }: ServerTools) =>
    conditions.length ? fns.or(server.global.eq(true), server.assignments.some(inChainOf(conditions))) : server.global.eq(true);
}

async function toollessServers(chain: McpChain, known: ReadonlySet<string>, ids: readonly string[] | null): Promise<Map<string, ReadinessRow>> {
  if (ids && !ids.length) return new Map();
  const enabled = db.orm.public.McpServer.where({ enabled: true });
  const scoped = ids ? enabled.where((server) => server.id.in([...ids])) : enabled.where(offeredTo(chain));
  const rows = await scoped
    .select(...DETAIL_FIELDS, "global", "globalAccess", "toolsRestricted", "allowedTools", "tools", "toolActions")
    .include("assignments", (assignments) => assignments.with(mcpAssignmentRules))
    .all();
  const found = new Map<string, ReadinessRow>();
  for (const row of rows) {
    if (known.has(row.id) || !whitelistAllows(chain, row.id)) continue;
    const explained = explainAccess(
      {
        defaultAccess: defaultAccessOf(row),
        toolsRestricted: row.toolsRestricted,
        allowedTools: asStringArray(row.allowedTools),
        tools: classifyTools(toolSpecs(row.tools), toolActionsOf(row.toolActions)),
      },
      assignmentViews(row.assignments),
      chain,
    );
    if (explained.state === "granted" && explained.level !== "none" && !explained.tools.length) found.set(row.id, row);
  }
  return found;
}

async function personalCredentialServers(chain: McpChain, ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length || !personalPossible(chain)) return new Set();
  const rows = await db.orm.public.McpUserCredential.where(personalCredentialWhere(chain))
    .where((credential) => credential.serverId.in([...ids]))
    .select("serverId")
    .all();
  return new Set(rows.map((row) => row.serverId));
}

async function scopeGaps(records: ReadonlyMap<string, McpServerRecord>, granted: readonly string[]): Promise<Set<string>> {
  const oauth = granted.flatMap((id) => {
    const record = records.get(id);
    return record?.authType === "oauth" && record.oauthGrant === "authorization_code" ? [record] : [];
  });
  if (!oauth.length) return new Set();
  const credentials = oauth.filter((record) => record.credentialId);
  const installations = oauth.filter((record) => !record.credentialId && record.installationId);
  const shared = oauth.filter((record) => !record.credentialId && !record.installationId);
  const [personal, company, server] = await Promise.all([
    credentials.length
      ? db.orm.public.McpUserOAuthLogin.where((login) => login.credentialId.in(credentials.map((record) => record.credentialId!)))
          .select("credentialId", "needsScope")
          .all()
      : [],
    installations.length
      ? db.orm.public.McpInstallationLogin.where((login) => login.installationId.in(installations.map((record) => record.installationId!)))
          .select("installationId", "needsScope")
          .all()
      : [],
    shared.length
      ? db.orm.public.McpOAuthLogin.where((login) => login.serverId.in(shared.map((record) => record.id)))
          .select("serverId", "needsScope")
          .all()
      : [],
  ]);
  const needing = new Set([
    ...personal.filter((row) => row.needsScope).map((row) => `c:${row.credentialId}`),
    ...company.filter((row) => row.needsScope).map((row) => `i:${row.installationId}`),
    ...server.filter((row) => row.needsScope).map((row) => `s:${row.serverId}`),
  ]);
  return new Set(
    oauth
      .filter((record) =>
        needing.has(record.credentialId ? `c:${record.credentialId}` : record.installationId ? `i:${record.installationId}` : `s:${record.id}`),
      )
      .map((record) => record.id),
  );
}

export async function mcpReadiness(chain: McpChain, serverIds?: readonly string[]): Promise<McpReadiness[]> {
  const requested = serverIds ? [...new Set(serverIds)] : null;
  const allowed = requested ? requested.filter((id) => whitelistAllows(chain, id)) : null;
  if (requested && !allowed?.length) return requested.map(unavailableReadiness);
  const scoped: McpChain = allowed ? { ...chain, serverIds: allowed } : chain;
  const { servers, records, lackingCredentials } = await loadMcpServers(scoped);
  const granted = new Map(servers.map((server) => [server.serverId, server]));
  const lacking = new Set(lackingCredentials);
  const known = new Set([...granted.keys(), ...lacking]);
  const remaining = allowed ? allowed.filter((id) => !known.has(id)) : null;
  const [toolless, details, needsScope] = await Promise.all([
    toollessServers(scoped, known, remaining),
    detailRows([...known]),
    scopeGaps(records, [...granted.keys()]),
  ]);
  const personal = await personalCredentialServers(chain, [...toolless.keys()]);
  const rows = new Map([...details, ...toolless]);
  const ids = requested ?? [...rows.values()].sort((a, b) => a.name.localeCompare(b.name)).map((row) => row.id);
  return ids.map((id) =>
    readinessOf(
      id,
      {
        granted: granted.get(id) ?? null,
        lacking: lacking.has(id),
        toolless: toolless.has(id),
        needsScope: needsScope.has(id),
        hasPersonal: personal.has(id),
        row: rows.get(id) ?? null,
      },
      chain,
    ),
  );
}

export async function loadMcpReadiness(raw?: unknown): Promise<McpReadiness[]> {
  const session = await requireActor();
  if (!opensMcp(session) && !canIssueMcpAccess(session)) throw new AuthError("FORBIDDEN");
  const parsed = mcpReadinessSchema.safeParse(raw ?? {});
  if (!parsed.success) throw new Error("VALIDATION");
  return mcpReadiness(await selfMcpChain(session), parsed.data.serverIds);
}

export async function serverReadiness(chain: McpChain, serverId: string): Promise<McpReadiness> {
  const [readiness] = await mcpReadiness(chain, [serverId]);
  return readiness ?? unavailableReadiness(serverId);
}

const ENDPOINT_HINTS: Partial<Record<McpReadinessState, (name: string, action: McpReadinessAction) => string>> = {
  needs_my_credential: (name, action) =>
    action.kind === "connect_personal"
      ? `${name} needs your own sign-in. Connect your account for this server in LLM Hub under MCP servers, Access, then reconnect.`
      : `${name} needs personal credentials for this person. Ask a company admin to add them in LLM Hub.`,
  person_only: (name) =>
    `${name} works only with personal credentials, which a project key cannot have. Ask an admin to allow company or shared credentials for it.`,
  needs_company_credential: (name, action) =>
    action.kind === "ask_company_admin"
      ? `${name} is not connected for your company yet. Ask a company admin to connect it in LLM Hub under MCP servers.`
      : `${name} needs a company connection, and this access belongs to no company. Ask an admin.`,
  needs_shared_signin: (name) => `${name} is not signed in yet. Ask an admin to sign in to it in LLM Hub under MCP servers.`,
  no_tools: (name) => `${name} offers no tools at your access level. Ask an admin to check its tools or your access.`,
};

export function readinessHint(readiness: McpReadiness | null): string {
  if (!readiness?.server) return "";
  return ENDPOINT_HINTS[readiness.state]?.(readiness.server.name, readiness.nextAction) ?? "";
}
