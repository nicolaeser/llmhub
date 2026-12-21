import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";
import { isUniqueViolation } from "@/lib/db/errors";
import { writeAudit } from "@/lib/audit";
import { AuthError } from "@/lib/auth/errors";
import { requireActor } from "@/lib/auth/guards";
import { companyOf } from "@/lib/auth/scope";
import { mcpCapabilities, setsUpCompany } from "@/lib/mcp/capabilities";
import { loginView } from "@/lib/mcp/catalog";
import { insertInstance, MCP_INSTANCE_SLUG_CONSTRAINT } from "@/lib/mcp/instance-store";
import { revokeAndForget } from "@/lib/mcp/oauth-revoke";
import { opensMcp, visibleToCompany } from "@/lib/mcp/scope";
import { parse, secretFor } from "@/lib/mcp/server-input";
import { probeHosted } from "@/lib/mcp/hosted-probe";
import { probe, rememberProbedConnection } from "@/lib/mcp/server-probe";
import {
  applyInstallation,
  credentialFallbackOf,
  credentialModeOf,
  installableMode,
  installationOAuthAllowed,
  installAuthTypeOf,
  instanceScopeOf,
  instanceTarget,
  instanceSlugOf,
  personalCredentialWhere,
  serverKindOf,
  serverRecord,
  visibleInstances,
  type InstanceRow,
} from "@/lib/mcp/toolset";
import { forgetUpstream } from "@/lib/mcp/upstream";
import { checkServerUrl } from "@/lib/mcp/url-guard";
import { authNameValid, authUsesName, installedAuthName } from "@/schemas/mcp";
import {
  mcpInstanceCreateSchema,
  mcpInstanceListSchema,
  mcpInstanceTargetSchema,
  mcpInstanceTestSchema,
  mcpInstanceUpdateSchema,
} from "@/schemas/mcp-instances";
import type { AuthenticatedSession } from "@/types/auth";
import type {
  McpCapabilities,
  McpChain,
  McpInstanceConnection,
  McpInstanceDraft,
  McpInstanceList,
  McpInstanceSaved,
  McpInstanceTestResult,
  McpInstanceView,
  McpPersonalCredentialView,
  McpProbeResult,
  McpServerRecord,
} from "@/types/mcp";

export {
  instanceConnection,
  instanceScopeOf,
  instanceSlugOf,
  visibleInstances,
  type InstanceCredentialRow,
  type InstanceRow,
  type InstanceServerRow,
} from "@/lib/mcp/toolset";

const SERVER_FIELDS = [
  "id",
  "name",
  "url",
  "kind",
  "spec",
  "internal",
  "enabled",
  "credentialMode",
  "credentialFallback",
  "authType",
  "authHeader",
  "authSecret",
  "oauthGrant",
  "oauthClientId",
  "oauthScopes",
  "transport",
  "protocolVersion",
  "tools",
] as const;

const INSTANCE_FIELDS = [
  "id",
  "serverId",
  "orgId",
  "name",
  "slug",
  "description",
  "enabled",
  "baseUrl",
  "authType",
  "authHeader",
  "authSecret",
  "lastError",
  "checkedAt",
  "createdAt",
  "updatedAt",
] as const;

type LoginRow = { status: string; scope: string; needsScope: string; expiresAt: Date | null; connectedAt: Date };

type StoredInstance = {
  id: string;
  serverId: string;
  orgId: string | null;
  name: string;
  slug: string | null;
  description: string;
  enabled: boolean;
  baseUrl: string;
  authType: string;
  authHeader: string;
  authSecret: string;
  lastError: string;
  checkedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  org: { alias: string } | null;
  oauthLogin: (LoginRow & { status: string }) | null;
};

type ViewerCredential = {
  id: string;
  installationId: string | null;
  enabled: boolean;
  authType: string;
  authHeader: string;
  authSecret: string;
  lastError: string;
  checkedAt: Date | null;
  oauthLogin: LoginRow | null;
};

export function instanceServerQuery(chain: Pick<McpChain, "orgId" | "memberId" | "projectId" | "userId">, q: Queryable = db) {
  const orgId = chain.orgId || "__none__";
  return q.orm.public.McpServer.select(...SERVER_FIELDS)
    .include("oauthLogin", (login) => login.select("status"))
    .include("installations", (installations) =>
      installations
        .where({ enabled: true })
        .where((installation, { fns }) => fns.or(installation.orgId.isNull(), installation.orgId.eq(orgId)))
        .select("id", "orgId", "name", "slug", "enabled", "baseUrl", "authType", "authHeader", "authSecret")
        .include("oauthLogin", (login) => login.select("status"))
        .orderBy([(installation) => installation.createdAt.asc(), (installation) => installation.id.asc()]),
    )
    .include("userCredentials", (credentials) =>
      credentials
        .where(personalCredentialWhere(chain))
        .select("id", "instanceKey", "authType", "authHeader", "authSecret")
        .include("oauthLogin", (login) => login.select("status")),
    );
}

export async function loadVisibleInstances(
  serverId: string,
  chain: Pick<McpChain, "orgId" | "memberId" | "projectId" | "userId">,
  q: Queryable = db,
): Promise<McpInstanceConnection[]> {
  const row = await instanceServerQuery(chain, q).where({ id: serverId, enabled: true }).first();
  return row ? visibleInstances(row, chain) : [];
}

export function sessionInstanceChain(session: AuthenticatedSession): Pick<McpChain, "orgId" | "memberId" | "projectId" | "userId"> {
  return { orgId: companyOf(session) ?? "", memberId: "", projectId: "", userId: session.user.id };
}

export function canEditInstanceScope(capabilities: Pick<McpCapabilities, "managePlatform" | "setupCompany">, orgId: string | null): boolean {
  return orgId ? setsUpCompany(capabilities, orgId) : capabilities.managePlatform;
}

function seesInstanceScope(session: AuthenticatedSession, capabilities: McpCapabilities, orgId: string | null): boolean {
  if (!orgId) return true;
  const company = companyOf(session);
  if (company) return orgId === company;
  return capabilities.view || canEditInstanceScope(capabilities, orgId);
}

export function assertInstanceEditor(session: AuthenticatedSession, orgId: string | null): void {
  const capabilities = mcpCapabilities(session);
  if (canEditInstanceScope(capabilities, orgId)) return;
  if (!seesInstanceScope(session, capabilities, orgId)) throw new Error("NOT_FOUND");
  throw new AuthError("FORBIDDEN");
}

function shownUrl(url: string): string {
  const origin = URL.canParse(url) ? new URL(url).origin : "";
  return origin === "null" ? "" : origin;
}

function credentialView(credential: ViewerCredential | undefined): McpPersonalCredentialView | null {
  if (!credential) return null;
  return {
    id: credential.id,
    authType: installAuthTypeOf(credential.authType),
    authHeader: credential.authHeader,
    hasSecret: Boolean(credential.authSecret),
    enabled: credential.enabled,
    oauth: credential.authType === "oauth" ? loginView(credential.oauthLogin) : null,
    lastError: credential.lastError,
    checkedAt: credential.checkedAt?.toISOString() ?? null,
  };
}

export function instanceView(row: StoredInstance, canEdit: boolean, mine?: ViewerCredential): McpInstanceView {
  return {
    id: row.id,
    serverId: row.serverId,
    scope: instanceScopeOf(row),
    orgId: row.orgId,
    orgLabel: row.orgId ? row.org?.alias || row.orgId : "",
    name: row.name || row.org?.alias || instanceSlugOf(row),
    slug: instanceSlugOf(row),
    description: row.description,
    enabled: row.enabled,
    baseUrl: canEdit ? row.baseUrl : shownUrl(row.baseUrl),
    authType: installAuthTypeOf(row.authType),
    authHeader: canEdit ? row.authHeader : "",
    hasSecret: Boolean(row.authSecret),
    oauth: row.authType === "oauth" ? loginView(row.oauthLogin) : null,
    lastError: row.lastError,
    checkedAt: row.checkedAt?.toISOString() ?? null,
    canEdit,
    myCredential: credentialView(mine),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function instanceRows(q: Queryable = db) {
  return q.orm.public.McpInstallation.select(...INSTANCE_FIELDS)
    .include("org", (org) => org.select("alias"))
    .include("oauthLogin", (login) => login.select("status", "scope", "needsScope", "expiresAt", "connectedAt"))
    .orderBy([(row) => row.createdAt.asc(), (row) => row.id.asc()]);
}

async function storedInstance(serverId: string, instanceId: string): Promise<StoredInstance> {
  const row = await instanceRows().where({ id: instanceId, serverId }).first();
  if (!row) throw new Error("NOT_FOUND");
  return row;
}

async function viewerCredentials(serverId: string, userId: string): Promise<Map<string, ViewerCredential>> {
  const rows = await db.orm.public.McpUserCredential.where({ serverId, userId })
    .where((credential) => credential.installationId.isNotNull())
    .select("id", "installationId", "enabled", "authType", "authHeader", "authSecret", "lastError", "checkedAt")
    .include("oauthLogin", (login) => login.select("status", "scope", "needsScope", "expiresAt", "connectedAt"))
    .all();
  return new Map(rows.map((row) => [row.installationId ?? "", row]));
}

async function serverFor(serverId: string, company: string | null) {
  const query = db.orm.public.McpServer.where({ id: serverId })
    .select(...SERVER_FIELDS)
    .include("oauthLogin", (login) => login.select("status"));
  const row = await (company ? query.where(visibleToCompany(company)) : query).first();
  if (!row) throw new Error("NOT_FOUND");
  return row;
}

type ServerRow = Awaited<ReturnType<typeof serverFor>>;

function assertInstanceServer(server: ServerRow, orgId: string | null): void {
  const kind = serverKindOf(server.kind);
  if (kind === "media" || kind === "knowledge") throw new Error("VALIDATION");
  if (!orgId) return;
  const mode = credentialModeOf(server);
  if (!installableMode(mode, mode === "person" ? credentialFallbackOf(server.credentialFallback) : "none")) throw new Error("VALIDATION");
}

export async function requireInstanceEditor(): Promise<AuthenticatedSession> {
  const session = await requireActor();
  const capabilities = mcpCapabilities(session);
  if (!capabilities.managePlatform && !capabilities.setupCompany.all && !capabilities.setupCompany.orgIds.length)
    throw new AuthError("FORBIDDEN");
  return session;
}

function assertScopeEditor(session: AuthenticatedSession, orgId: string | null): void {
  if (!canEditInstanceScope(mcpCapabilities(session), orgId)) throw new AuthError("FORBIDDEN");
}

async function editableInstance(session: AuthenticatedSession, serverId: string, instanceId: string) {
  const server = await serverFor(serverId, companyOf(session));
  const existing = await storedInstance(server.id, instanceId);
  assertInstanceEditor(session, existing.orgId);
  return { session, server, existing };
}

async function companyAlias(orgId: string | null): Promise<string> {
  if (!orgId) return "";
  const org = await db.orm.public.Organization.where({ id: orgId }).select("alias").first();
  if (!org) throw new Error("ORG_NOT_FOUND");
  return org.alias;
}

type ConnectionInput = {
  enabled: boolean;
  baseUrl: string;
  authType: string;
  authHeader: string;
  secret: string;
  clearSecret: boolean;
};

function connectionSettings(server: ServerRow, input: ConnectionInput, previous: { authType: string; authSecret: string } | null) {
  if (input.authType === "oauth" && !installationOAuthAllowed(server)) throw new Error("VALIDATION");
  if (input.baseUrl) {
    const verdict = checkServerUrl(input.baseUrl, server.internal);
    if (!verdict.ok) throw new Error(verdict.code);
  }
  const authHeader = authUsesName(input.authType) ? input.authHeader : "";
  if (!authNameValid(input.authType, authHeader || installedAuthName(input.authType, "", server))) throw new Error("VALIDATION");
  const kept = previous && previous.authType === input.authType ? previous.authSecret : "";
  const authSecret = input.authType === "oauth" ? "" : secretFor(input.authType, input, kept);
  if (input.enabled && input.authType !== "none" && input.authType !== "oauth" && !authSecret) throw new Error("MCP_SECRET_REQUIRED");
  return { enabled: input.enabled, baseUrl: input.baseUrl, authType: input.authType, authHeader, authSecret };
}

function auditShape(row: {
  id: string;
  orgId: string | null;
  name: string;
  slug: string | null;
  description: string;
  enabled: boolean;
  baseUrl: string;
  authType: string;
  authHeader: string;
  authSecret: string;
}) {
  return {
    instanceId: row.id,
    scope: instanceScopeOf(row),
    orgId: row.orgId,
    name: row.name,
    slug: row.slug,
    description: row.description,
    enabled: row.enabled,
    baseUrl: row.baseUrl,
    authType: row.authType,
    authHeader: row.authHeader,
    hasSecret: Boolean(row.authSecret),
  };
}

function failedProbe(error: McpProbeResult["error"]): McpProbeResult {
  return { connected: false, tools: [], serverName: "", error, transport: null, protocolVersion: "", era: null };
}

function probeRecord(record: McpServerRecord): Promise<McpProbeResult> {
  return record.kind === "hosted" ? probeHosted(record) : probe(record);
}

function testedKind(server: ServerRow): boolean {
  const kind = serverKindOf(server.kind);
  return kind === "remote" || kind === "hosted";
}

function draftRecord(server: ServerRow, existing: InstanceRow | null, draft: McpInstanceDraft): McpServerRecord {
  const authHeader = installedAuthName(draft.authType, authUsesName(draft.authType) ? draft.authHeader : "", server);
  const kept = existing && existing.authType === draft.authType ? existing.authSecret : "";
  return {
    ...instanceTarget(serverRecord(server), existing?.id ?? "", draft.baseUrl || existing?.baseUrl || server.url),
    authType: draft.authType,
    authHeader,
    authSecret: secretFor(draft.authType, { secret: draft.secret }, kept),
  };
}

async function probeDraft(server: ServerRow, existing: InstanceRow | null, draft: McpInstanceDraft): Promise<McpInstanceTestResult> {
  const record = draftRecord(server, existing, draft);
  const verdict = checkServerUrl(record.url, record.internal);
  const probed = verdict.ok ? await probeRecord(record) : failedProbe(verdict.code);
  return { ...probed, instanceId: existing?.id ?? null, checkedAt: new Date().toISOString() };
}

async function probeInstance(server: ServerRow, instance: InstanceRow & { serverId?: string }): Promise<McpInstanceTestResult> {
  const record = applyInstallation(server, serverRecord(server), instance);
  const result = record ? await probeRecord(record) : failedProbe("MCP_AUTH_REQUIRED");
  const checkedAt = new Date();
  await db.orm.public.McpInstallation.where({ id: instance.id }).updateAndCount({
    lastError: result.connected ? "" : result.error,
    checkedAt,
  });
  rememberProbedConnection(record, result);
  return { ...result, instanceId: instance.id, checkedAt: checkedAt.toISOString() };
}

function probeable(server: ServerRow, enabled: boolean): boolean {
  return enabled && server.enabled && testedKind(server);
}

async function savedInstance(server: ServerRow, instanceId: string, test: boolean): Promise<McpInstanceSaved> {
  const stored = await storedInstance(server.id, instanceId);
  const result = test && probeable(server, stored.enabled) ? await probeInstance(server, stored) : null;
  const fresh = result ? await storedInstance(server.id, instanceId) : stored;
  return { instance: instanceView(fresh, true), test: result };
}

export async function listMcpInstances(raw: unknown): Promise<McpInstanceList> {
  const session = await requireActor();
  const capabilities = mcpCapabilities(session);
  const company = companyOf(session);
  if (!opensMcp(session) && !capabilities.setupCompany.all && !capabilities.setupCompany.orgIds.length) throw new AuthError("FORBIDDEN");
  const input = parse(mcpInstanceListSchema, raw);
  if (company && input.orgId && input.orgId !== company) throw new AuthError("FORBIDDEN");
  const server = await serverFor(input.serverId, company);
  const orgId = company ?? input.orgId ?? null;
  const rows = await instanceRows()
    .where({ serverId: server.id })
    .where((row, { fns }) => (orgId ? fns.or(row.orgId.isNull(), row.orgId.eq(orgId)) : row.id.isNotNull()))
    .all();
  const visible = rows.filter(
    (row) => !row.orgId || row.orgId === company || capabilities.view || canEditInstanceScope(capabilities, row.orgId),
  );
  const mine = await viewerCredentials(server.id, session.user.id);
  return {
    serverId: server.id,
    instances: visible.map((row) => instanceView(row, canEditInstanceScope(capabilities, row.orgId), mine.get(row.id))),
    canManagePlatform: capabilities.managePlatform,
    companyIds: capabilities.setupCompany.all ? "all" : [...capabilities.setupCompany.orgIds],
  };
}

export async function createMcpInstance(raw: unknown): Promise<McpInstanceSaved> {
  const session = await requireInstanceEditor();
  const input = parse(mcpInstanceCreateSchema, raw);
  assertScopeEditor(session, input.orgId);
  const server = await serverFor(input.serverId, companyOf(session));
  assertInstanceServer(server, input.orgId);
  await companyAlias(input.orgId);
  const settings = connectionSettings(server, input, null);
  const data = { serverId: server.id, orgId: input.orgId, name: input.name, description: input.description, ...settings };
  const created = await insertInstance(data, input.slug);
  forgetUpstream(server.id);
  await writeAudit({
    actor: session.user.id,
    action: "mcp_instance.create",
    objectType: "mcp_server",
    objectId: server.id,
    after: auditShape({ ...data, id: created.id, slug: created.slug }),
  });
  return savedInstance(server, created.id, true);
}

export async function updateMcpInstance(raw: unknown): Promise<McpInstanceSaved> {
  const actor = await requireInstanceEditor();
  const input = parse(mcpInstanceUpdateSchema, raw);
  const { session, server, existing } = await editableInstance(actor, input.serverId, input.instanceId);
  assertInstanceServer(server, existing.orgId);
  const settings = connectionSettings(server, input, existing);
  if (existing.authType === "oauth" && input.authType !== "oauth") {
    await revokeAndForget({ serverId: server.id, installationId: existing.id }, server.internal);
  }
  const slug = input.slug ?? instanceSlugOf(existing);
  const changes = { name: input.name, description: input.description, slug, ...settings };
  try {
    await db.orm.public.McpInstallation.where({ id: existing.id }).updateAndCount(changes);
  } catch (err) {
    if (isUniqueViolation(err, MCP_INSTANCE_SLUG_CONSTRAINT)) throw new Error("MCP_INSTANCE_SLUG_TAKEN", { cause: err });
    throw err;
  }
  forgetUpstream(server.id);
  await writeAudit({
    actor: session.user.id,
    action: "mcp_instance.update",
    objectType: "mcp_server",
    objectId: server.id,
    before: auditShape(existing),
    after: auditShape({ ...existing, ...changes }),
  });
  return savedInstance(server, existing.id, true);
}

async function revokeInstanceLogins(serverId: string, instanceId: string, internal: boolean): Promise<void> {
  await revokeAndForget({ serverId, installationId: instanceId }, internal);
  const credentials = await db.orm.public.McpUserCredential.where({ serverId, installationId: instanceId })
    .where((credential) => credential.oauthLogin.some())
    .select("id")
    .all();
  for (const credential of credentials) await revokeAndForget({ serverId, credentialId: credential.id }, internal);
}

export async function deleteMcpInstance(raw: unknown): Promise<{ serverId: string; instanceId: string }> {
  const actor = await requireInstanceEditor();
  const input = parse(mcpInstanceTargetSchema, raw);
  const { session, server, existing } = await editableInstance(actor, input.serverId, input.instanceId);
  await revokeInstanceLogins(server.id, existing.id, server.internal);
  await db.orm.public.McpInstallation.where({ id: existing.id }).deleteAndCount();
  forgetUpstream(server.id);
  await writeAudit({
    actor: session.user.id,
    action: "mcp_instance.delete",
    objectType: "mcp_server",
    objectId: server.id,
    before: auditShape(existing),
  });
  return { serverId: server.id, instanceId: existing.id };
}

export async function testMcpInstance(raw: unknown): Promise<McpInstanceTestResult> {
  const session = await requireInstanceEditor();
  const input = parse(mcpInstanceTestSchema, raw);
  const target = input.instanceId ? await editableInstance(session, input.serverId, input.instanceId) : null;
  const existing = target?.existing ?? null;
  const orgId = existing ? existing.orgId : input.orgId;
  if (!target) assertScopeEditor(session, orgId);
  const server = target?.server ?? (await serverFor(input.serverId, companyOf(session)));
  assertInstanceServer(server, orgId);
  if (!testedKind(server)) throw new Error("VALIDATION");
  let result: McpInstanceTestResult;
  if (input.draft) {
    result = await probeDraft(server, existing, input.draft);
  } else if (existing) {
    result = await probeInstance(server, existing);
  } else {
    throw new Error("VALIDATION");
  }
  await writeAudit({
    actor: session.user.id,
    action: "mcp_instance.test",
    objectType: "mcp_server",
    objectId: server.id,
    after: { instanceId: existing?.id ?? null, orgId, draft: Boolean(input.draft), connected: result.connected, error: result.error },
  });
  return result;
}
