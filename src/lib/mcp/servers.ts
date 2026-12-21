import "server-only";
import db from "@/lib/db/prisma";
import { isUniqueViolation } from "@/lib/db/errors";
import type { JsonValue } from "@/lib/db/types";
import { requireActor } from "@/lib/auth/guards";
import { companyOf, inCompany } from "@/lib/auth/scope";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { AuthError } from "@/lib/auth/errors";
import { writeAudit } from "@/lib/audit";
import { seal } from "@/lib/crypto";
import { defaultAccessData, replaceCompanyMcpAssignments, replaceMcpAssignments, targetOptions } from "@/lib/mcp/assignments";
import { builderModels } from "@/lib/mcp/builder";
import {
  canConnectPersonalMcp,
  editsMcpRules,
  installableServer,
  mcpAccess,
  mcpRuleCompany,
  opensMcp,
  requireMcpManager,
  seesMcp,
  visibleToCompany,
} from "@/lib/mcp/scope";
import { mcpCapabilities } from "@/lib/mcp/capabilities";
import { saveMcpInstallation } from "@/lib/mcp/catalog";
import { revokeServerLogins } from "@/lib/mcp/oauth-revoke";
import { toolSpecOf } from "@/lib/mcp/hosted";
import { mcpOAuthRedirectUri } from "@/lib/mcp/oauth";
import { assertUrl, connectionFields, parse, secretFor, secretRequired } from "@/lib/mcp/server-input";
import { probe, storeProbe, testInstallation } from "@/lib/mcp/server-probe";
import { auditShape, loadRow, loadVisibleRow, scopedView, serverRows, viewOf, type ServerRow } from "@/lib/mcp/server-view";
import { credentialModeOf, installableMode, serverRecord } from "@/lib/mcp/toolset";
import { forgetUpstream } from "@/lib/mcp/upstream";
import { MEDIA_SERVER_URL, mediaKindsOf, mediaToolSpecs } from "@/lib/mcp/media";
import { KNOWLEDGE_SERVER_URL, knowledgeToolSpecs } from "@/lib/mcp/knowledge-tools";
import { scopeOf } from "@/lib/rag/scope";
import { routePool } from "@/lib/gateway/routing/route-pool";
import { rebaseTools } from "@/lib/mcp/base-url";
import { defaultAccessOf } from "@/lib/mcp/resolve";
import {
  BUILDER_JEV_MODEL_KEY,
  BUILDER_MODEL_KEY,
  authUsesName,
  hostedServerSchema,
  knowledgeServerSchema,
  mcpAssignmentsSchema,
  mcpServerInputSchema,
  mcpTargetsQuerySchema,
  mediaServerSchema,
} from "@/schemas/mcp";

import type { z } from "zod";
import type { AuthenticatedSession } from "@/types/auth";
import type { McpKnowledgeSpec, McpKnowledgeStoreChoice, McpMediaModel, McpMediaSpec } from "@/types/mcp";

async function savedServer(write: () => Promise<{ id: string } | null>): Promise<ServerRow> {
  let saved: { id: string } | null;
  try {
    saved = await write();
  } catch (err) {
    if (isUniqueViolation(err)) throw new Error("NAME_EXISTS", { cause: err });
    throw err;
  }
  if (!saved) throw new Error("NOT_FOUND");
  return loadRow(saved.id);
}

export async function loadMcpServerList() {
  const session = await requireActor();
  if (!opensMcp(session)) throw new AuthError("FORBIDDEN");
  const company = companyOf(session);
  const access = mcpAccess(session, company);
  const canRead = seesMcp(session);
  const canConnectPersonal = canConnectPersonalMcp(session);
  const baseRows = canRead
    ? company
      ? serverRows().where(visibleToCompany(company))
      : serverRows()
    : company
      ? serverRows().where({ enabled: true, credentialMode: "person" }).where(visibleToCompany(company))
      : serverRows().where({ enabled: true, credentialMode: "person" });
  const [rows, setting, jevSetting, models, mediaModels, knowledgeStores, companies] = await Promise.all([
    baseRows.orderBy((server) => server.name.asc()).all(),
    access.canManage ? db.orm.public.Setting.where({ key: BUILDER_MODEL_KEY }).first() : null,
    access.canManage ? db.orm.public.Setting.where({ key: BUILDER_JEV_MODEL_KEY }).first() : null,
    access.canManage ? builderModels() : [],
    access.canManage ? mediaModelChoices() : [],
    access.canManage ? knowledgeStoreChoices(session) : [],
    access.canInstall
      ? (company ? db.orm.public.Organization.where({ id: company }) : db.orm.public.Organization)
          .select("id", "alias")
          .orderBy((org) => org.alias.asc())
          .all()
      : [],
  ]);
  return {
    servers: rows.map((row) => viewOf(row, access.canManage, company, session.user.id, canRead)),
    ...access,
    capabilities: mcpCapabilities(session),
    canRead,
    canConnectPersonal,
    companyId: company,
    companies,
    redirectUri: access.canManage ? mcpOAuthRedirectUri() : "",
    builderModel: setting?.value ?? "",
    builderJevModel: jevSetting?.value ?? "",
    models,
    mediaModels,
    knowledgeStores,
    canTestModels: access.canManage && hasPerm(session.permissions, PERMISSIONS.SETTINGS_MANAGE),
  };
}

export async function loadCompanyMcpServers(rawOrgId: unknown) {
  const session = await requireActor();
  if (!seesMcp(session)) throw new AuthError("FORBIDDEN");
  const orgId = typeof rawOrgId === "string" ? rawOrgId : "";
  if (!orgId) throw new Error("MISSING_ID");
  if (!inCompany(session, orgId)) throw new AuthError("FORBIDDEN");
  const org = await db.orm.public.Organization.where({ id: orgId }).select("id", "alias").first();
  if (!org) throw new Error("ORG_NOT_FOUND");
  const rows = await serverRows()
    .where(installableServer)
    .where((server) => server.kind.notIn(["media", "knowledge"]))
    .orderBy((server) => server.name.asc())
    .all();
  const access = mcpAccess(session, companyOf(session));
  const canRead = seesMcp(session);
  return {
    company: org,
    servers: rows.map((row) => viewOf(row, access.canManage, org.id, session.user.id, canRead)),
    canInstall: access.canInstall,
  };
}

export async function saveCompanyMcpInstallation(raw: unknown) {
  const saved = await saveMcpInstallation(raw);
  const session = await requireActor();
  const test = await testInstallation(saved.serverId, saved.orgId);
  const access = mcpAccess(session, companyOf(session));
  return {
    server: viewOf(await loadRow(saved.serverId), access.canManage, saved.orgId, session.user.id, seesMcp(session)),
    test,
  };
}

export async function presentMcpServer(id: string) {
  const session = await requireActor();
  if (!opensMcp(session)) throw new AuthError("FORBIDDEN");
  const row = seesMcp(session) ? await loadRow(id) : await loadVisibleRow(id, companyOf(session));
  if (!seesMcp(session) && (!row.enabled || credentialModeOf(row) !== "person")) throw new Error("NOT_FOUND");
  return { server: scopedView(row, session) };
}

export async function createMcpServer(raw: unknown) {
  const session = await requireMcpManager();
  const input = parse(mcpServerInputSchema, raw);
  assertUrl(input.url, input.internal);
  const credentialMode = input.credentialMode;
  const credentialFallback = credentialMode === "person" ? input.credentialFallback : "none";
  const template = installableMode(credentialMode, credentialFallback);
  const usesShared = credentialMode === "shared" || (credentialMode === "person" && credentialFallback === "shared");
  const authSecret = secretFor(input.authType, input, "");
  if (usesShared && secretRequired(input) && !authSecret) throw new Error("MCP_SECRET_REQUIRED");
  const created = await savedServer(() =>
    db.orm.public.McpServer.select("id").create({
      name: input.name,
      description: input.description,
      url: input.url,
      authType: input.authType,
      ...connectionFields(input),
      authSecret,
      internal: input.internal,
      enabled: input.enabled,
      template,
      credentialMode,
      credentialFallback,
      toolsRestricted: input.toolsRestricted,
      allowedTools: [...new Set(input.allowedTools)],
    }),
  );
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.create",
    objectType: "mcp_server",
    objectId: created.id,
    after: auditShape(created),
  });
  if (usesShared) {
    const refreshed = await storeProbe(created.id, await probe(serverRecord(created)));
    return { server: scopedView(refreshed, session) };
  }
  const result = await probe(serverRecord(created));
  const refreshed = result.connected ? await storeProbe(created.id, result) : created;
  return { server: scopedView(refreshed, session) };
}

export async function createHostedMcpServer(raw: unknown) {
  const session = await requireMcpManager();
  const parsed = parse(hostedServerSchema, raw);
  const input = { ...parsed, tools: rebaseTools(parsed.baseUrl, parsed.tools) };
  assertUrl(input.baseUrl, input.internal);
  const credentialMode = input.credentialMode !== "shared" ? input.credentialMode : input.template ? "company" : "shared";
  const credentialFallback = credentialMode === "person" ? input.credentialFallback : "none";
  const template = installableMode(credentialMode, credentialFallback);
  const tools = input.tools.map(toolSpecOf);
  const created = await savedServer(() =>
    db.orm.public.McpServer.select("id").create({
      name: input.name,
      description: input.description,
      url: input.baseUrl,
      kind: "hosted",
      spec: {
        tools: input.tools,
        ...(input.headers ? { headers: input.headers } : {}),
        ...(input.session ? { session: input.session } : {}),
      } as JsonValue,
      authType: input.authType,
      authHeader: authUsesName(input.authType) ? input.authHeader : "",
      authSecret: input.secret.trim() ? seal(input.secret.trim()) : "",
      internal: input.internal,
      enabled: true,
      template,
      credentialMode,
      credentialFallback,
      tools: tools as unknown as JsonValue,
      refreshedAt: new Date(),
    }),
  );
  const assignments = input.assignments;
  if (input.defaultAccess !== "none" || assignments.length) {
    const saved = await replaceMcpAssignments(created.id, input.defaultAccess, assignments);
    if (!saved) {
      await db.orm.public.McpServer.where({ id: created.id }).delete();
      throw new Error("VALIDATION");
    }
  }
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.create",
    objectType: "mcp_server",
    objectId: created.id,
    after: {
      ...auditShape(created),
      kind: "hosted",
      tools: tools.map((tool) => tool.name),
      defaultAccess: input.defaultAccess,
      template,
      assignments: assignments.length,
    },
  });
  return { server: scopedView(await loadRow(created.id), session) };
}

async function mediaModelChoices(): Promise<McpMediaModel[]> {
  const groups = await db.orm.public.ModelGroup.where({ enabled: true })
    .select("alias", "displayName")
    .include("deployments", (deployments) =>
      deployments.select("kind", "model").include("provider", (provider) => provider.select("kind", "internal")),
    )
    .orderBy((group) => group.alias.asc())
    .all();
  return groups
    .filter((group) => group.deployments.some((route) => routePool(route) === "api"))
    .map((group) => ({
      alias: group.alias,
      label: group.displayName || group.alias,
      kinds: mediaKindsOf([group.alias, group.displayName, ...group.deployments.map((route) => route.model)]),
    }));
}

type MediaInput = { imageModel: string; speechModel: string; speechVoice: string; videoModel: string; transcriptionModel: string };

function mediaSpecOf(input: MediaInput): McpMediaSpec {
  return {
    image: { model: input.imageModel },
    speech: { model: input.speechModel, voice: input.speechModel ? input.speechVoice : "" },
    video: { model: input.videoModel },
    transcription: { model: input.transcriptionModel },
  };
}

async function assertMediaModels(spec: McpMediaSpec): Promise<void> {
  const known = new Set((await mediaModelChoices()).map((choice) => choice.alias));
  const chosen = [spec.image.model, spec.speech.model, spec.video.model, spec.transcription.model].filter(Boolean);
  if (chosen.some((alias) => !known.has(alias))) throw new Error("VALIDATION");
}

function mediaFields(spec: McpMediaSpec) {
  return {
    spec: spec as unknown as JsonValue,
    tools: mediaToolSpecs(spec) as unknown as JsonValue,
    refreshedAt: new Date(),
  };
}

export async function createMediaMcpServer(raw: unknown) {
  const session = await requireMcpManager();
  const input = parse(mediaServerSchema, raw);
  const spec = mediaSpecOf(input);
  await assertMediaModels(spec);
  const created = await savedServer(() =>
    db.orm.public.McpServer.select("id").create({
      name: input.name,
      description: input.description,
      url: MEDIA_SERVER_URL,
      kind: "media",
      internal: false,
      enabled: input.enabled,
      ...defaultAccessData(input.defaultAccess),
      ...mediaFields(spec),
    }),
  );
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.create",
    objectType: "mcp_server",
    objectId: created.id,
    after: { ...auditShape(created), kind: "media", media: spec },
  });
  return { server: scopedView(await loadRow(created.id), session) };
}

export async function updateMediaMcpServer(raw: { id: string } & Record<string, unknown>) {
  const session = await requireMcpManager();
  if (!raw?.id || typeof raw.id !== "string") throw new Error("MISSING_ID");
  const { id, ...fields } = raw;
  const input = parse(mediaServerSchema, fields);
  const before = await loadRow(id);
  if (before.kind !== "media") throw new Error("VALIDATION");
  const spec = mediaSpecOf(input);
  await assertMediaModels(spec);
  const updated = await savedServer(() =>
    db.orm.public.McpServer.where({ id })
      .select("id")
      .update({
        name: input.name,
        description: input.description,
        enabled: input.enabled,
        ...defaultAccessData(input.defaultAccess),
        ...mediaFields(spec),
      }),
  );
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.update",
    objectType: "mcp_server",
    objectId: id,
    before: auditShape(before),
    after: { ...auditShape(updated), media: spec },
  });
  return { server: scopedView(updated, session) };
}

function seesKnowledge(session: Pick<AuthenticatedSession, "permissions">): boolean {
  return hasPerm(session.permissions, PERMISSIONS.KNOWLEDGE_READ) || hasPerm(session.permissions, PERMISSIONS.KNOWLEDGE_MANAGE);
}

async function knowledgeStoreChoices(session: AuthenticatedSession): Promise<McpKnowledgeStoreChoice[]> {
  if (!seesKnowledge(session)) return [];
  const company = companyOf(session);
  const rows = await (company ? db.orm.public.VectorStore.where({ orgId: company }) : db.orm.public.VectorStore)
    .select("id", "name", "orgId", "projectId", "memberId", "userId")
    .include("org", (org) => org.select("alias"))
    .orderBy([(store) => store.name.asc(), (store) => store.id.asc()])
    .limit(1000)
    .all();
  return rows.map((row) => ({ id: row.id, name: row.name, orgName: row.org?.alias ?? "", scope: scopeOf(row) }));
}

async function knowledgeSpecOf(session: AuthenticatedSession, input: z.infer<typeof knowledgeServerSchema>): Promise<McpKnowledgeSpec> {
  const base = { maxResults: input.maxResults, allowRead: input.allowRead };
  if (input.allStores) return { storeIds: "all", ...base };
  if (!seesKnowledge(session)) throw new AuthError("FORBIDDEN");
  const storeIds = [...new Set(input.storeIds)];
  const company = companyOf(session);
  const stores = db.orm.public.VectorStore.where((store) => store.id.in(storeIds));
  const found = storeIds.length ? await (company ? stores.where({ orgId: company }) : stores).select("id").all() : [];
  if (found.length !== storeIds.length) throw new Error("VALIDATION");
  return { storeIds, ...base };
}

function knowledgeFields(spec: McpKnowledgeSpec) {
  return {
    spec: spec as unknown as JsonValue,
    tools: knowledgeToolSpecs(spec) as unknown as JsonValue,
    refreshedAt: new Date(),
  };
}

function knowledgeAudit(spec: McpKnowledgeSpec) {
  return { storeIds: spec.storeIds, maxResults: spec.maxResults, allowRead: spec.allowRead };
}

export async function createKnowledgeMcpServer(raw: unknown) {
  const session = await requireMcpManager();
  const input = parse(knowledgeServerSchema, raw);
  const spec = await knowledgeSpecOf(session, input);
  const created = await savedServer(() =>
    db.orm.public.McpServer.select("id").create({
      name: input.name,
      description: input.description,
      url: KNOWLEDGE_SERVER_URL,
      kind: "knowledge",
      internal: false,
      enabled: input.enabled,
      ...defaultAccessData(input.defaultAccess),
      ...knowledgeFields(spec),
    }),
  );
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.create",
    objectType: "mcp_server",
    objectId: created.id,
    after: { ...auditShape(created), kind: "knowledge", knowledge: knowledgeAudit(spec) },
  });
  return { server: scopedView(await loadRow(created.id), session) };
}

export async function updateKnowledgeMcpServer(raw: { id: string } & Record<string, unknown>) {
  const session = await requireMcpManager();
  if (!raw?.id || typeof raw.id !== "string") throw new Error("MISSING_ID");
  const { id, ...fields } = raw;
  const input = parse(knowledgeServerSchema, fields);
  const before = await loadRow(id);
  if (before.kind !== "knowledge") throw new Error("VALIDATION");
  const spec = await knowledgeSpecOf(session, input);
  const updated = await savedServer(() =>
    db.orm.public.McpServer.where({ id })
      .select("id")
      .update({
        name: input.name,
        description: input.description,
        enabled: input.enabled,
        ...defaultAccessData(input.defaultAccess),
        ...knowledgeFields(spec),
      }),
  );
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.update",
    objectType: "mcp_server",
    objectId: id,
    before: auditShape(before),
    after: { ...auditShape(updated), knowledge: knowledgeAudit(spec) },
  });
  return { server: scopedView(updated, session) };
}

export async function updateMcpServer(raw: { id: string } & Record<string, unknown>) {
  const session = await requireMcpManager();
  if (!raw?.id || typeof raw.id !== "string") throw new Error("MISSING_ID");
  const before = await loadRow(raw.id);
  if (before.kind === "media" || before.kind === "knowledge") throw new Error("VALIDATION");
  const input = parse(mcpServerInputSchema, raw);
  assertUrl(input.url, input.internal);
  const credentialMode = input.credentialMode;
  const credentialFallback = credentialMode === "person" ? input.credentialFallback : "none";
  const template = installableMode(credentialMode, credentialFallback);
  const usesShared = credentialMode === "shared" || (credentialMode === "person" && credentialFallback === "shared");
  if (before.kind === "hosted") {
    if (input.authType === "oauth") throw new Error("VALIDATION");
    const authSecret = secretFor(input.authType, input, before.authSecret);
    if (usesShared && secretRequired(input) && !authSecret) throw new Error("MCP_SECRET_REQUIRED");
    const fields = connectionFields(input);
    const updated = await savedServer(() =>
      db.orm.public.McpServer.where({ id: raw.id })
        .select("id")
        .update({
          name: input.name,
          description: input.description,
          url: input.url,
          authType: input.authType,
          ...fields,
          authSecret,
          internal: input.internal,
          enabled: input.enabled,
          template,
          credentialMode,
          credentialFallback,
          toolsRestricted: input.toolsRestricted,
          allowedTools: [...new Set(input.allowedTools)],
        }),
    );
    forgetUpstream(raw.id);
    await writeAudit({
      actor: session.user.id,
      action: "mcp_server.update",
      objectType: "mcp_server",
      objectId: updated.id,
      before: auditShape(before),
      after: auditShape(updated),
    });
    return { server: scopedView(updated, session) };
  }
  const authSecret = secretFor(input.authType, input, before.authSecret);
  if (usesShared && secretRequired(input) && !authSecret) throw new Error("MCP_SECRET_REQUIRED");
  const fields = connectionFields(input);
  const identityChanged =
    before.url !== input.url ||
    before.authType !== input.authType ||
    before.oauthGrant !== fields.oauthGrant ||
    before.oauthClientId !== fields.oauthClientId ||
    before.authSecret !== authSecret ||
    credentialModeOf(before) !== credentialMode;
  const connectionChanged =
    identityChanged ||
    before.authHeader !== fields.authHeader ||
    before.oauthScopes !== fields.oauthScopes ||
    before.internal !== input.internal ||
    before.credentialFallback !== credentialFallback;
  if (identityChanged) await revokeServerLogins(raw.id, before.internal);
  const updated = await savedServer(() =>
    db.transaction(async (tx) => {
      if (identityChanged) await tx.orm.public.McpOAuthLogin.where({ serverId: raw.id }).deleteAndCount();
      const changed = await tx.orm.public.McpServer.where({ id: raw.id })
        .select("id")
        .update({
          name: input.name,
          description: input.description,
          url: input.url,
          authType: input.authType,
          ...fields,
          authSecret,
          internal: input.internal,
          enabled: input.enabled,
          template,
          credentialMode,
          credentialFallback,
          toolsRestricted: input.toolsRestricted,
          allowedTools: [...new Set(input.allowedTools)],
          ...(connectionChanged ? { lastError: "", refreshedAt: null } : {}),
          ...(before.url !== input.url ? { tools: [], transport: "streamable_http", protocolVersion: "" } : {}),
        });
      if (!changed) throw new Error("NOT_FOUND");
      return changed;
    }),
  );
  if (connectionChanged) forgetUpstream(raw.id);
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.update",
    objectType: "mcp_server",
    objectId: updated.id,
    before: auditShape(before),
    after: { ...auditShape(updated), ...(identityChanged && before.oauthLogin ? { oauthDisconnected: true } : {}) },
  });
  if (!updated.enabled) return { server: scopedView(updated, session) };
  if (usesShared) {
    const refreshed = await storeProbe(updated.id, await probe(serverRecord(updated)));
    return { server: scopedView(refreshed, session) };
  }
  const result = await probe(serverRecord(updated));
  const refreshed = result.connected ? await storeProbe(updated.id, result) : updated;
  return { server: scopedView(refreshed, session) };
}

export async function setMcpServerEnabled(input: { id: string; enabled: boolean }) {
  const session = await requireMcpManager();
  if (!input?.id) throw new Error("MISSING_ID");
  const before = await loadRow(input.id);
  const changed = await db.orm.public.McpServer.where({ id: input.id })
    .select("id")
    .update({ enabled: Boolean(input.enabled) });
  if (!changed) throw new Error("NOT_FOUND");
  const updated = await loadRow(input.id);
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.update",
    objectType: "mcp_server",
    objectId: updated.id,
    before: { enabled: before.enabled },
    after: { enabled: updated.enabled },
  });
  return { server: scopedView(updated, session) };
}

export async function deleteMcpServer(id: string) {
  const session = await requireMcpManager();
  if (!id) throw new Error("MISSING_ID");
  const before = await loadRow(id);
  await revokeServerLogins(id, before.internal);
  const deleted = await db.orm.public.McpServer.where({ id }).delete();
  if (!deleted) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.delete",
    objectType: "mcp_server",
    objectId: id,
    before: auditShape(before),
  });
  return { id };
}

export async function loadMcpTargets(raw?: unknown) {
  const session = await requireActor();
  if (!editsMcpRules(session)) throw new AuthError("FORBIDDEN");
  const input = parse(mcpTargetsQuerySchema, raw ?? {});
  const company = await mcpRuleCompany(session, input.orgId);
  return { options: await targetOptions(company), companyId: company };
}

export async function saveMcpAssignments(raw: unknown) {
  const session = await requireActor();
  if (!editsMcpRules(session)) throw new AuthError("FORBIDDEN");
  const input = parse(mcpAssignmentsSchema, raw);
  const company = await mcpRuleCompany(session, input.orgId);
  if (company && !(await db.orm.public.McpServer.where({ id: input.serverId }).where(visibleToCompany(company)).select("id").first())) {
    throw new Error("NOT_FOUND");
  }
  const before = await loadRow(input.serverId);
  const saved = company
    ? await replaceCompanyMcpAssignments(input.serverId, company, input.assignments)
    : await replaceMcpAssignments(input.serverId, input.defaultAccess, input.assignments);
  if (!saved) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.assign",
    objectType: "mcp_server",
    objectId: input.serverId,
    before: { defaultAccess: defaultAccessOf(before), assignments: before.assignments.length },
    after: {
      ...(company ? { orgId: company } : {}),
      defaultAccess: saved.defaultAccess,
      assignments: saved.assignments.map((row) => ({
        scope: row.scope,
        id: row.id,
        access: row.access,
        extraTools: row.extraTools,
        blockedTools: row.blockedTools,
      })),
    },
  });
  return { server: scopedView(await loadRow(input.serverId), session, company) };
}
