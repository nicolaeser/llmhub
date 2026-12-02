import "server-only";
import { isIP } from "node:net";
import prisma from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { AuthError } from "@/lib/auth/errors";
import { requireActor } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { companyOf, inCompany, keyScope } from "@/lib/auth/scope";
import { digest, randomToken } from "@/lib/crypto";
import { resolveKeyTenancy } from "@/lib/gateway/access/key-tenancy";
import { MCP_TOKEN_PREFIX } from "@/lib/keys/kind";
import { rotateKeySecret } from "@/lib/keys/manage";
import { pauseView } from "@/lib/keys/pause";
import { assignmentData } from "@/lib/mcp/assignments";
import { cleanGrant, levelRank, ruleAccessOf } from "@/lib/mcp/resolve";
import { managesMcpRules } from "@/lib/mcp/scope";
import { grantableKnowledgeBases, MAX_TOKEN_KNOWLEDGE_BASES } from "@/lib/mcp/kb-endpoint";
import { checkSystemPermissions, systemPermissionChoices } from "@/lib/mcp/system/access";
import { systemPermissionList } from "@/lib/mcp/system/permissions";
import { loadMcpServers } from "@/lib/mcp/toolset";
import { sessionKnowledgeAccess } from "@/lib/rag/access";
import { mcpTokenCreateSchema, mcpTokenTargetSchema } from "@/schemas/mcp";
import type { Prisma } from "@/generated/prisma/client";
import type { AuthenticatedSession } from "@/types/auth";
import type { KeyBindingRow } from "@/types/keys";
import type {
  McpAccessKeyInput,
  McpAccessLevel,
  McpChain,
  McpGrantableKnowledgeBase,
  McpGrantableServer,
  McpIssuedAccessKey,
  McpIssuedToken,
  McpTokenIssue,
  McpTokensPage,
  McpTokenStatus,
  McpTokenTarget,
  McpTokenTargetOption,
  McpTokenView,
  McpToolSpec,
} from "@/types/mcp";

const OAUTH_PREFIX = "oauth-";

const MCP_TOKEN_PREFIX_LENGTH = 12;

function secretFor(kind: McpAccessKeyInput["kind"]): { secret: string | null; prefix: string; hash: string } {
  if (kind === "mcp") {
    const secret = `${MCP_TOKEN_PREFIX}${randomToken()}`;
    return { secret, prefix: secret.slice(0, MCP_TOKEN_PREFIX_LENGTH), hash: digest(secret) };
  }
  const prefix = `${OAUTH_PREFIX}${randomToken().slice(0, MCP_TOKEN_PREFIX_LENGTH - OAUTH_PREFIX.length)}`;
  return { secret: null, prefix, hash: digest(randomToken()) };
}

async function ownerTenancy(input: McpAccessKeyInput) {
  if (input.memberId) {
    const member = await prisma.member.findUnique({ where: { id: input.memberId }, select: { id: true, orgId: true, teamId: true } });
    if (!member || (input.orgId && member.orgId !== input.orgId)) throw new Error("MEMBER_NOT_FOUND");
    return { memberId: member.id, projectId: null, teamId: member.teamId, orgId: member.orgId };
  }
  if (input.projectId) {
    const project = await prisma.project.findUnique({ where: { id: input.projectId }, select: { id: true, orgId: true, teamId: true } });
    if (!project?.orgId || (input.orgId && project.orgId !== input.orgId)) throw new Error("PROJECT_NOT_FOUND");
    return { memberId: null, projectId: project.id, teamId: project.teamId, orgId: project.orgId };
  }
  if (!input.userId) throw new Error("VALIDATION");
  return { memberId: null, projectId: null, teamId: null, orgId: input.orgId || null };
}

function grantRows(keyId: string, input: McpAccessKeyInput): Prisma.McpAssignmentCreateManyInput[] {
  return Object.entries(input.access).flatMap(([serverId, access]) => {
    const grant = cleanGrant({ access, extraTools: [], blockedTools: [] });
    return grant ? [assignmentData(serverId, { scope: "key", id: keyId, ...grant })] : [];
  });
}

async function checkServers(serverIds: string[], access: McpAccessKeyInput["access"]): Promise<void> {
  if (Object.keys(access).some((id) => !serverIds.includes(id))) throw new Error("VALIDATION");
  if (!serverIds.length) return;
  const found = await prisma.mcpServer.count({ where: { id: { in: serverIds } } });
  if (found !== serverIds.length) throw new Error("NOT_FOUND");
}

async function checkKnowledgeBases(storeIds: string[]): Promise<void> {
  if (storeIds.length > MAX_TOKEN_KNOWLEDGE_BASES) throw new Error("VALIDATION");
  if (!storeIds.length) return;
  const found = await prisma.vectorStore.count({ where: { id: { in: storeIds } } });
  if (found !== storeIds.length) throw new Error("NOT_FOUND");
}

function grantsAnything(input: Pick<McpAccessKeyInput, "serverIds" | "knowledgeStoreIds" | "systemPermissions">): boolean {
  return Boolean(input.serverIds.length || input.knowledgeStoreIds?.length || input.systemPermissions?.length);
}

export async function issueMcpAccessKey(input: McpAccessKeyInput): Promise<McpIssuedAccessKey> {
  const serverIds = [...new Set(input.serverIds)];
  const knowledgeStoreIds = [...new Set(input.knowledgeStoreIds ?? [])];
  const systemPermissions = systemPermissionList(input.systemPermissions ?? []);
  if (!grantsAnything({ ...input, serverIds, knowledgeStoreIds, systemPermissions })) throw new Error("VALIDATION");
  if (systemPermissions.length && (!input.userId || input.memberId || input.projectId)) throw new Error("VALIDATION");
  await checkServers(serverIds, input.access);
  await checkKnowledgeBases(knowledgeStoreIds);
  const name = input.name.trim().slice(0, 80);
  if (!name) throw new Error("VALIDATION");
  if (input.expiresAt && input.expiresAt.getTime() <= Date.now()) throw new Error("VALIDATION");
  const tenancy = await ownerTenancy(input);
  const { secret, prefix, hash } = secretFor(input.kind);
  const key = await prisma.$transaction(async (tx) => {
    const row = await tx.virtualKey.create({
      data: {
        kind: input.kind,
        hash,
        prefix,
        keyAlias: name,
        userId: input.userId || null,
        ...tenancy,
        mcpServerIds: serverIds,
        knowledgeStoreIds,
        systemPermissions,
        allowedIps: input.allowedIps ?? [],
        expiresAt: input.expiresAt ?? null,
      },
      select: { id: true, prefix: true },
    });
    const rows = grantRows(row.id, input);
    if (rows.length) await tx.mcpAssignment.createMany({ data: rows });
    return row;
  });
  await writeAudit({
    actor: input.actor,
    action: "key.create",
    objectType: "key",
    objectId: key.id,
    after: {
      kind: input.kind,
      alias: name,
      prefix: key.prefix,
      ...tenancy,
      userId: input.userId || null,
      serverIds,
      knowledgeStoreIds,
      systemPermissions,
      access: input.access,
      allowedIps: input.allowedIps ?? [],
      expiresAt: input.expiresAt?.toISOString() ?? null,
    },
  });
  return { keyId: key.id, prefix: key.prefix, ...(secret ? { secret } : {}) };
}

export async function revokeMcpAccessKey(keyId: string, actor: string): Promise<boolean> {
  const existing = await prisma.virtualKey.findUnique({
    where: { id: keyId },
    select: { id: true, kind: true, keyAlias: true, prefix: true },
  });
  if (!existing || existing.kind === "api") return false;
  const removed = await prisma.virtualKey.deleteMany({ where: { id: existing.id, kind: existing.kind } });
  if (!removed.count) return false;
  await writeAudit({
    actor,
    action: "key.revoke",
    objectType: "key",
    objectId: existing.id,
    after: { kind: existing.kind, alias: existing.keyAlias, prefix: existing.prefix },
  });
  return true;
}

const TARGET_LIMIT = 1000;

const DAY_MS = 86_400_000;

type TokenOwner = KeyBindingRow & { userId: string };

function managesKeys(session: AuthenticatedSession): boolean {
  return hasPerm(session.permissions, PERMISSIONS.KEYS_MANAGE);
}

function connectsSelf(session: AuthenticatedSession): boolean {
  return hasPerm(session.permissions, PERMISSIONS.MCP_CONNECT);
}

function bindsOthers(session: AuthenticatedSession): boolean {
  return managesKeys(session) && hasPerm(session.permissions, PERMISSIONS.TENANCY_MANAGE);
}

export function canIssueMcpAccess(session: AuthenticatedSession): boolean {
  return managesKeys(session) || connectsSelf(session);
}

function mayIssueFor(session: AuthenticatedSession, target: McpTokenTarget): boolean {
  return managesKeys(session) || (target.kind === "self" && connectsSelf(session));
}

function requireIssuer(session: AuthenticatedSession, target: McpTokenTarget): void {
  if (!mayIssueFor(session, target)) throw new AuthError("FORBIDDEN");
}

async function requireTokenUser(): Promise<AuthenticatedSession> {
  const session = await requireActor();
  if (!canIssueMcpAccess(session) && !hasPerm(session.permissions, PERMISSIONS.KEYS_READ)) throw new AuthError("FORBIDDEN");
  return session;
}

async function requireTokenIssuer(): Promise<AuthenticatedSession> {
  const session = await requireActor();
  if (!canIssueMcpAccess(session)) throw new AuthError("FORBIDDEN");
  return session;
}

function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error("VALIDATION");
  return parsed.data;
}

export async function mcpTokenTargets(session: AuthenticatedSession): Promise<McpTokenTargetOption[]> {
  const self: McpTokenTargetOption = { target: { kind: "self" }, label: session.user.username || session.user.email, detail: "" };
  if (!bindsOthers(session)) return [self];
  const company = companyOf(session);
  const inScope = company ? { orgId: company } : {};
  const [members, projects] = await Promise.all([
    prisma.member.findMany({
      where: { ...inScope, blocked: false },
      orderBy: { name: "asc" },
      select: { id: true, name: true, email: true, org: { select: { alias: true } } },
      take: TARGET_LIMIT,
    }),
    prisma.project.findMany({
      where: { ...inScope, orgId: company ?? { not: null } },
      orderBy: { alias: "asc" },
      select: { id: true, alias: true, org: { select: { alias: true } } },
      take: TARGET_LIMIT,
    }),
  ]);
  return [
    self,
    ...members.map((row): McpTokenTargetOption => ({
      target: { kind: "member", id: row.id },
      label: row.name || row.email,
      detail: row.org.alias,
    })),
    ...projects.map((row): McpTokenTargetOption => ({
      target: { kind: "project", id: row.id },
      label: row.alias,
      detail: row.org?.alias ?? "",
    })),
  ];
}

async function targetOwner(session: AuthenticatedSession, target: McpTokenTarget): Promise<TokenOwner> {
  const none = { memberId: null, projectId: null, teamId: null };
  if (target.kind === "self") return { ...none, userId: session.user.id, orgId: companyOf(session) };
  if (!bindsOthers(session)) throw new AuthError("FORBIDDEN");
  if (target.kind === "member") {
    const member = await prisma.member.findUnique({ where: { id: target.id }, select: { id: true, orgId: true, teamId: true } });
    if (!member || !inCompany(session, member.orgId)) throw new Error("MEMBER_NOT_FOUND");
    return { ...none, userId: session.user.id, memberId: member.id, teamId: member.teamId, orgId: member.orgId };
  }
  const project = await prisma.project.findUnique({ where: { id: target.id }, select: { id: true, orgId: true, teamId: true } });
  if (!project?.orgId || !inCompany(session, project.orgId)) throw new Error("PROJECT_NOT_FOUND");
  return { ...none, userId: session.user.id, projectId: project.id, teamId: project.teamId, orgId: project.orgId };
}

async function chainOfOwner(owner: TokenOwner): Promise<McpChain> {
  const { tenancy, active } = await resolveKeyTenancy(owner);
  if (!active) throw new Error("NOT_FOUND");
  return { orgId: tenancy.orgId, teamId: tenancy.teamId, projectId: tenancy.projectId, memberId: tenancy.memberId, keyId: "" };
}

function levelOfTools(tools: readonly Pick<McpToolSpec, "action">[]): McpAccessLevel {
  if (tools.some((tool) => !tool.action || tool.action === "delete")) return "all";
  return tools.some((tool) => tool.action === "write") ? "write" : "read";
}

export function lowestUsefulLevel(tools: readonly Pick<McpToolSpec, "action">[]): McpAccessLevel {
  if (tools.some((tool) => tool.action === "read")) return "read";
  return tools.some((tool) => tool.action === "write") ? "write" : "all";
}

async function grantableServers(chain: McpChain): Promise<McpGrantableServer[]> {
  const { servers, records } = await loadMcpServers(chain);
  if (!servers.length) return [];
  const rows = await prisma.mcpServer.findMany({
    where: { id: { in: servers.map((server) => server.serverId) } },
    select: { id: true, description: true },
  });
  const descriptions = new Map(rows.map((row) => [row.id, row.description]));
  return servers.map((server) => ({
    serverId: server.serverId,
    name: server.serverName,
    description: descriptions.get(server.serverId) ?? "",
    kind: records.get(server.serverId)?.kind ?? "remote",
    level: levelOfTools(server.tools),
    usefulFrom: lowestUsefulLevel(server.tools),
    toolCount: server.tools.length,
  }));
}

export async function mcpTokenServers(session: AuthenticatedSession, target: McpTokenTarget): Promise<McpGrantableServer[]> {
  requireIssuer(session, target);
  return grantableServers(await chainOfOwner(await targetOwner(session, target)));
}

async function knowledgeBasesOf(session: AuthenticatedSession, owner: TokenOwner, target: McpTokenTarget): Promise<McpGrantableKnowledgeBase[]> {
  if (target.kind === "self" && !(await sessionKnowledgeAccess(session)).enabled) return [];
  return grantableKnowledgeBases(owner);
}

export async function mcpTokenKnowledgeBases(session: AuthenticatedSession, target: McpTokenTarget): Promise<McpGrantableKnowledgeBase[]> {
  requireIssuer(session, target);
  return knowledgeBasesOf(session, await targetOwner(session, target), target);
}

async function checkTokenKnowledgeBases(session: AuthenticatedSession, owner: TokenOwner, input: McpTokenIssue): Promise<string[]> {
  const requested = input.knowledgeStoreIds ?? [];
  if (new Set(requested).size !== requested.length || requested.length > MAX_TOKEN_KNOWLEDGE_BASES) throw new Error("VALIDATION");
  if (!requested.length) return [];
  const grantable = new Set((await knowledgeBasesOf(session, owner, input.target)).map((store) => store.id));
  if (requested.some((id) => !grantable.has(id))) throw new AuthError("FORBIDDEN");
  return requested;
}

export async function issueMcpToken(session: AuthenticatedSession, input: McpTokenIssue): Promise<McpIssuedAccessKey> {
  requireIssuer(session, input.target);
  const owner = await targetOwner(session, input.target);
  const grantable = new Map((await grantableServers(await chainOfOwner(owner))).map((server) => [server.serverId, server]));
  if (new Set(input.servers.map((entry) => entry.serverId)).size !== input.servers.length) throw new Error("VALIDATION");
  const knowledgeStoreIds = await checkTokenKnowledgeBases(session, owner, input);
  const systemPermissions = checkSystemPermissions(session, input.systemPermissions, input.target);
  if (!input.servers.length && !knowledgeStoreIds.length && !systemPermissions.length) throw new Error("VALIDATION");
  for (const entry of input.servers) {
    const server = grantable.get(entry.serverId);
    if (!server) throw new AuthError("FORBIDDEN");
    if (entry.access === "none") throw new Error("VALIDATION");
    if (entry.access !== "inherit" && levelRank(entry.access) > levelRank(server.level)) throw new AuthError("FORBIDDEN");
  }
  if ((input.allowedIps ?? []).some((ip) => isIP(ip) === 0)) throw new Error("VALIDATION");
  return issueMcpAccessKey({
    kind: input.kind,
    name: input.name,
    orgId: owner.orgId,
    memberId: owner.memberId,
    projectId: owner.projectId,
    userId: owner.userId,
    serverIds: input.servers.map((entry) => entry.serverId),
    access: Object.fromEntries(input.servers.map((entry) => [entry.serverId, entry.access])),
    knowledgeStoreIds,
    systemPermissions,
    expiresAt: input.expiresAt,
    allowedIps: input.allowedIps ?? [],
    actor: session.user.id,
  });
}

const tokenSelect = {
  id: true,
  kind: true,
  keyAlias: true,
  prefix: true,
  userId: true,
  orgId: true,
  memberId: true,
  projectId: true,
  mcpServerIds: true,
  knowledgeStoreIds: true,
  systemPermissions: true,
  allowedIps: true,
  blocked: true,
  paused: true,
  pausedUntil: true,
  expiresAt: true,
  lastUsedAt: true,
  createdAt: true,
  member: { select: { name: true, email: true } },
  project: { select: { alias: true } },
  user: { select: { username: true } },
  mcp: { select: { serverId: true, access: true } },
} as const;

type TokenRow = Prisma.VirtualKeyGetPayload<{ select: typeof tokenSelect }>;

function statusOf(row: TokenRow, now: Date): McpTokenStatus {
  if (row.blocked) return "blocked";
  if (row.expiresAt && row.expiresAt <= now) return "expired";
  return pauseView(row, now).paused ? "paused" : "active";
}

function ownerOf(row: TokenRow, selfId: string): McpTokenView["owner"] {
  if (row.memberId) return { kind: "member", label: row.member?.name || row.member?.email || "" };
  if (row.projectId) return { kind: "project", label: row.project?.alias ?? "" };
  return { kind: row.userId === selfId ? "self" : "user", label: row.user?.username ?? "" };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

type TokenNames = { servers: ReadonlyMap<string, string>; stores: ReadonlyMap<string, string> };

function tokenView(row: TokenRow, names: TokenNames, selfId: string, now = new Date()): McpTokenView {
  const access = new Map(row.mcp.map((rule) => [rule.serverId, ruleAccessOf(rule.access)]));
  return {
    id: row.id,
    kind: row.kind === "oauth" ? "oauth" : "mcp",
    name: row.keyAlias,
    prefix: row.prefix,
    owner: ownerOf(row, selfId),
    servers: row.mcpServerIds.map((serverId) => ({ serverId, name: names.servers.get(serverId) ?? "", access: access.get(serverId) ?? "inherit" })),
    knowledgeBases: row.knowledgeStoreIds.map((id) => ({ id, name: names.stores.get(id) ?? "" })),
    systemPermissions: systemPermissionList(row.systemPermissions),
    allowedIps: stringList(row.allowedIps),
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? "",
    expiresAt: row.expiresAt?.toISOString() ?? "",
    status: statusOf(row, now),
  };
}

async function serverNames(rows: readonly TokenRow[]): Promise<Map<string, string>> {
  const ids = [...new Set(rows.flatMap((row) => row.mcpServerIds))];
  if (!ids.length) return new Map();
  const servers = await prisma.mcpServer.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
  return new Map(servers.map((server) => [server.id, server.name]));
}

async function storeNames(rows: readonly TokenRow[]): Promise<Map<string, string>> {
  const ids = [...new Set(rows.flatMap((row) => row.knowledgeStoreIds))];
  if (!ids.length) return new Map();
  const stores = await prisma.vectorStore.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
  return new Map(stores.map((store) => [store.id, store.name || store.id]));
}

function tokenScope(session: AuthenticatedSession): Prisma.VirtualKeyWhereInput {
  if (hasPerm(session.permissions, PERMISSIONS.KEYS_READ)) return keyScope(session);
  return { userId: session.user.id, memberId: null, projectId: null };
}

function ownSelfToken(session: AuthenticatedSession): Prisma.VirtualKeyWhereInput {
  return managesKeys(session) ? {} : { userId: session.user.id, memberId: null, projectId: null };
}

async function tokenRows(session: AuthenticatedSession, where: Prisma.VirtualKeyWhereInput = {}): Promise<TokenRow[]> {
  return prisma.virtualKey.findMany({
    where: { AND: [tokenScope(session), where], kind: "mcp" },
    select: tokenSelect,
    orderBy: { createdAt: "desc" },
  });
}

async function viewsOf(session: AuthenticatedSession, rows: TokenRow[]): Promise<McpTokenView[]> {
  const [servers, stores] = await Promise.all([serverNames(rows), storeNames(rows)]);
  return rows.map((row) => tokenView(row, { servers, stores }, session.user.id));
}

async function oneToken(session: AuthenticatedSession, id: string): Promise<McpTokenView> {
  const [view] = await viewsOf(session, await tokenRows(session, { id }));
  if (!view) throw new Error("NOT_FOUND");
  return view;
}

export async function loadMcpTokensPage(): Promise<McpTokensPage> {
  const session = await requireTokenUser();
  const canManage = canIssueMcpAccess(session);
  const [tokens, targets] = await Promise.all([
    tokenRows(session).then((rows) => viewsOf(session, rows)),
    canManage ? mcpTokenTargets(session) : [],
  ]);
  return {
    tokens,
    targets,
    systemChoices: canManage ? systemPermissionChoices(session) : [],
    canManage,
    canManageOthers: managesKeys(session),
    canEditAccess: managesMcpRules(session, companyOf(session)),
  };
}

export async function loadMcpTokenServers(raw: unknown): Promise<McpGrantableServer[]> {
  const session = await requireTokenIssuer();
  return mcpTokenServers(session, parse(mcpTokenTargetSchema, raw));
}

export async function loadMcpTokenKnowledgeBases(raw: unknown): Promise<McpGrantableKnowledgeBase[]> {
  const session = await requireTokenIssuer();
  return mcpTokenKnowledgeBases(session, parse(mcpTokenTargetSchema, raw));
}

export async function createMcpToken(raw: unknown): Promise<McpIssuedToken> {
  const session = await requireTokenIssuer();
  const input = parse(mcpTokenCreateSchema, raw);
  const issued = await issueMcpToken(session, {
    kind: "mcp",
    target: input.target,
    name: input.name,
    servers: input.servers,
    knowledgeStoreIds: input.knowledgeStoreIds,
    systemPermissions: input.systemPermissions,
    expiresAt: input.days ? new Date(Date.now() + input.days * DAY_MS) : null,
    allowedIps: input.allowedIps,
  });
  return { token: await oneToken(session, issued.keyId), secret: issued.secret ?? "" };
}

async function ownToken(session: AuthenticatedSession, raw: unknown) {
  if (typeof raw !== "string" || !raw) throw new Error("MISSING_ID");
  const row = await prisma.virtualKey.findFirst({
    where: { AND: [tokenScope(session), ownSelfToken(session)], id: raw, kind: "mcp" },
    select: { id: true, kind: true, hash: true },
  });
  if (!row) throw new Error("NOT_FOUND");
  return row;
}

export async function rotateMcpToken(raw: unknown): Promise<McpIssuedToken> {
  const session = await requireTokenIssuer();
  const token = await ownToken(session, raw);
  const rotated = await rotateKeySecret(token, session.user.id);
  return { token: await oneToken(session, token.id), secret: rotated.key.key };
}

export async function revokeMcpToken(raw: unknown): Promise<{ id: string }> {
  const session = await requireTokenIssuer();
  const token = await ownToken(session, raw);
  if (!(await revokeMcpAccessKey(token.id, session.user.id))) throw new Error("NOT_FOUND");
  return { id: token.id };
}
