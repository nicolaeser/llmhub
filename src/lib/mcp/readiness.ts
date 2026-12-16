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
import { offersDefaultInstance } from "@/lib/mcp/default-instance";
import { MCP_DEFAULT_INSTANCE_SLUG } from "@/lib/mcp/instance-slug";
import {
  chainConditions,
  credentialFallbackOf,
  credentialModeOf,
  inChainOf,
  installableMode,
  installationOAuthAllowed,
  instanceScopeOf,
  instanceSlugOf,
  loadMcpServers,
  personalCredentialWhere,
  serverKindOf,
} from "@/lib/mcp/toolset";
import { mcpReadinessSchema } from "@/schemas/mcp-readiness";
import type {
  McpChain,
  McpCredentialMode,
  McpEffectiveServer,
  McpInstanceConnection,
  McpInstanceReadiness,
  McpInstanceReadinessState,
  McpInstanceRef,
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
  noInstance?: boolean;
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

function lackingState(row: ReadinessRow, chain: McpChain, noInstance: boolean): { state: McpReadinessState; nextAction: McpReadinessAction } {
  const mode = credentialModeOf(row);
  if (noInstance && mode !== "shared") return { state: "needs_company_credential", nextAction: chain.orgId ? ASK_COMPANY_ADMIN : ASK_ADMIN };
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
  const noInstance = Boolean(facts.noInstance);
  if (facts.lacking) return { serverId, ...lackingState(row, chain, noInstance), server, grant: null };
  if (facts.toolless && credentialModeOf(row) === "person" && !facts.hasPersonal) return { serverId, ...lackingState(row, chain, noInstance), server, grant: null };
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

type InstanceCandidateRow = {
  id: string;
  name: string;
  kind: string;
  credentialMode: string;
  credentialFallback: string;
  lastError: string;
  refreshedAt: Date | null;
  installations: { id: string; orgId: string | null; name: string; slug: string | null; lastError: string; checkedAt: Date | null }[];
};

type InstanceCandidate = McpInstanceRef & { lastError: string; checkedAt: string | null };

export function instanceCandidates(row: InstanceCandidateRow, chain: Pick<McpChain, "orgId">): InstanceCandidate[] {
  const own: InstanceCandidate = {
    id: null,
    slug: MCP_DEFAULT_INSTANCE_SLUG,
    name: row.name,
    scope: "default",
    orgId: null,
    lastError: row.lastError,
    checkedAt: row.refreshedAt?.toISOString() ?? null,
  };
  const kind = serverKindOf(row.kind);
  if (kind === "media" || kind === "knowledge") return [own];
  const mode = credentialModeOf(row);
  const fallback = mode === "person" ? credentialFallbackOf(row.credentialFallback) : "none";
  const ordered = [...row.installations].sort((a, b) => instanceSlugOf(a).localeCompare(instanceSlugOf(b)));
  const platform = ordered.filter((item) => !item.orgId);
  const company = installableMode(mode, fallback) && chain.orgId ? ordered.filter((item) => item.orgId === chain.orgId) : [];
  return [
    ...(offersDefaultInstance(mode, fallback) ? [own] : []),
    ...[...platform, ...company].map(
      (item): InstanceCandidate => ({
        id: item.id,
        slug: instanceSlugOf(item),
        name: item.name || instanceSlugOf(item),
        scope: instanceScopeOf(item),
        orgId: item.orgId,
        lastError: item.lastError,
        checkedAt: item.checkedAt?.toISOString() ?? null,
      }),
    ),
  ];
}

function missingState(candidate: McpInstanceRef, mode: McpCredentialMode, chain: McpChain): McpInstanceReadinessState {
  if (mode === "person" && personalPossible(chain)) return "needs_my_credential";
  return candidate.scope === "company" ? "needs_company_credential" : "needs_shared_signin";
}

export function instanceReadinessOf(
  row: InstanceCandidateRow,
  chain: McpChain,
  usable: readonly McpInstanceConnection[],
  scoped: ReadonlySet<string>,
): McpInstanceReadiness[] {
  const mode = credentialModeOf(row);
  const bySlug = new Map(usable.map((item) => [item.slug, item]));
  return instanceCandidates(row, chain).map((candidate) => {
    const connection = bySlug.get(candidate.slug);
    const state: McpInstanceReadinessState = connection
      ? scoped.has(gapKey(connection.record))
        ? "needs_scope"
        : "ready"
      : missingState(candidate, mode, chain);
    return { ...candidate, state };
  });
}

async function candidateRows(chain: McpChain, ids: readonly string[]): Promise<Map<string, InstanceCandidateRow>> {
  if (!ids.length) return new Map();
  const orgId = chain.orgId || "__none__";
  const rows = await db.orm.public.McpServer.where((server) => server.id.in([...ids]))
    .select("id", "name", "kind", "credentialMode", "credentialFallback", "lastError", "refreshedAt")
    .include("installations", (installations) =>
      installations
        .where({ enabled: true })
        .where((installation, { fns }) => fns.or(installation.orgId.isNull(), installation.orgId.eq(orgId)))
        .select("id", "orgId", "name", "slug", "lastError", "checkedAt"),
    )
    .all();
  return new Map(rows.map((row) => [row.id, row]));
}

export async function personalCredentialServers(chain: McpChain, ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length || !personalPossible(chain)) return new Set();
  const rows = await db.orm.public.McpUserCredential.where(personalCredentialWhere(chain))
    .where((credential) => credential.serverId.in([...ids]))
    .select("serverId", "instanceKey")
    .include("installation", (installation) => installation.select("orgId", "enabled"))
    .all();
  return new Set(
    rows
      .filter((row) => {
        if (!row.instanceKey) return true;
        const instance = row.installation;
        return Boolean(instance?.enabled && (!instance.orgId || instance.orgId === chain.orgId));
      })
      .map((row) => row.serverId),
  );
}

function gapKey(record: Pick<McpServerRecord, "id" | "credentialId" | "installationId">): string {
  if (record.credentialId) return `c:${record.credentialId}`;
  return record.installationId ? `i:${record.installationId}` : `s:${record.id}`;
}

async function scopeGaps(records: readonly McpServerRecord[]): Promise<Set<string>> {
  const oauth = records.filter((record) => record.authType === "oauth" && record.oauthGrant === "authorization_code");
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
  return new Set([
    ...personal.filter((row) => row.needsScope).map((row) => `c:${row.credentialId}`),
    ...company.filter((row) => row.needsScope).map((row) => `i:${row.installationId}`),
    ...server.filter((row) => row.needsScope).map((row) => `s:${row.serverId}`),
  ]);
}

export async function serverInstanceReadiness(
  chain: McpChain,
  serverId: string,
  connections: readonly McpInstanceConnection[],
): Promise<McpInstanceReadiness[]> {
  const [rows, gaps] = await Promise.all([candidateRows(chain, [serverId]), scopeGaps(connections.map((item) => item.record))]);
  const row = rows.get(serverId);
  return row ? instanceReadinessOf(row, chain, connections, gaps) : [];
}

function allNeedScope(connections: readonly McpInstanceConnection[] | undefined, gaps: ReadonlySet<string>): boolean {
  return Boolean(connections?.length && connections.every((item) => gaps.has(gapKey(item.record))));
}

export async function mcpReadiness(chain: McpChain, serverIds?: readonly string[]): Promise<McpReadiness[]> {
  const requested = serverIds ? [...new Set(serverIds)] : null;
  const allowed = requested ? requested.filter((id) => whitelistAllows(chain, id)) : null;
  if (requested && !allowed?.length) return requested.map(unavailableReadiness);
  const scoped: McpChain = allowed ? { ...chain, serverIds: allowed } : chain;
  const { servers, connections, lackingCredentials } = await loadMcpServers(scoped);
  const granted = new Map(servers.map((server) => [server.serverId, server]));
  const lacking = new Set(lackingCredentials);
  const known = new Set([...granted.keys(), ...lacking]);
  const remaining = allowed ? allowed.filter((id) => !known.has(id)) : null;
  const usable = [...granted.keys()].flatMap((id) => (connections.get(id) ?? []).map((item) => item.record));
  const [toolless, details, gaps] = await Promise.all([toollessServers(scoped, known, remaining), detailRows([...known]), scopeGaps(usable)]);
  const [personal, candidates] = await Promise.all([
    personalCredentialServers(chain, [...toolless.keys()]),
    candidateRows(chain, [...known, ...toolless.keys()]),
  ]);
  const rows = new Map([...details, ...toolless]);
  const ids = requested ?? [...rows.values()].sort((a, b) => a.name.localeCompare(b.name)).map((row) => row.id);
  return ids.map((id) => {
    const candidate = candidates.get(id);
    const readiness = readinessOf(
      id,
      {
        granted: granted.get(id) ?? null,
        lacking: lacking.has(id),
        toolless: toolless.has(id),
        needsScope: allNeedScope(connections.get(id), gaps),
        hasPersonal: personal.has(id),
        noInstance: candidate ? instanceCandidates(candidate, chain).length === 0 : false,
        row: rows.get(id) ?? null,
      },
      chain,
    );
    if (!readiness.server || !candidate) return readiness;
    return { ...readiness, instances: instanceReadinessOf(candidate, chain, connections.get(id) ?? [], gaps) };
  });
}

export async function loadMcpReadiness(raw?: unknown): Promise<McpReadiness[]> {
  const session = await requireActor();
  if (!opensMcp(session) && !canIssueMcpAccess(session)) throw new AuthError("FORBIDDEN");
  const parsed = mcpReadinessSchema.safeParse(raw ?? {});
  if (!parsed.success) throw new Error("VALIDATION");
  return mcpReadiness(await selfMcpChain(session), parsed.data.serverIds);
}

function instanceAction(instance: McpInstanceReadiness, server: McpReadinessServer, serverId: string, chain: McpChain): McpReadinessAction {
  const personal = chain.userId && !chain.memberId;
  if (instance.state === "ready") return NONE;
  if (instance.state === "needs_my_credential") return personal ? { kind: "connect_personal", serverId } : ASK_COMPANY_ADMIN;
  if (instance.state === "needs_scope" && server.credentialMode === "person" && personal) return { kind: "connect_personal", serverId };
  if (instance.state === "needs_company_credential" || instance.scope === "company") return chain.orgId ? ASK_COMPANY_ADMIN : ASK_ADMIN;
  return ASK_ADMIN;
}

export function pinnedReadiness(readiness: McpReadiness, slug: string, chain: McpChain): McpReadiness {
  const instance = readiness.instances?.find((item) => item.slug === slug);
  if (!instance || !readiness.server) return unavailableReadiness(readiness.serverId);
  const pinned = { ...readiness, instances: [instance] };
  if (readiness.state === "no_tools" || readiness.state === "person_only") return pinned;
  const usable = instance.state === "ready" || instance.state === "needs_scope";
  if (usable && !readiness.grant) return pinned;
  return {
    ...pinned,
    state: instance.state,
    nextAction: instanceAction(instance, readiness.server, readiness.serverId, chain),
    grant: usable ? readiness.grant : null,
  };
}

export async function serverReadiness(chain: McpChain, serverId: string, instance?: string): Promise<McpReadiness> {
  const [readiness] = await mcpReadiness(chain, [serverId]);
  if (!readiness) return unavailableReadiness(serverId);
  return instance ? pinnedReadiness(readiness, instance, chain) : readiness;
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
