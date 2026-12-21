import "server-only";
import db from "@/lib/db/prisma";
import type { JsonValue } from "@/lib/db/types";
import { writeAudit } from "@/lib/audit";
import { AuthError } from "@/lib/auth/errors";
import { requireActor } from "@/lib/auth/guards";
import { companyOf } from "@/lib/auth/scope";
import { seal } from "@/lib/crypto";
import { toolSpecs } from "@/lib/mcp/client";
import { assignmentData } from "@/lib/mcp/assignments";
import { cleanGrant, ruleAccessOf, toolActionsOf } from "@/lib/mcp/resolve";
import { mcpAccess, mcpRuleCompany, requireMcpManager, visibleToCompany } from "@/lib/mcp/scope";
import { installAuthTypeOf, installationOAuthAllowed } from "@/lib/mcp/toolset";
import { revokeAndForget } from "@/lib/mcp/oauth-revoke";
import { insertInstance, primaryCompanyInstance } from "@/lib/mcp/instance-store";
import { withSerializableRetry } from "@/lib/db/serializable";
import { checkServerUrl } from "@/lib/mcp/url-guard";
import { asStringArray } from "@/lib/gateway/core";
import { mcpInstallationAccessSchema } from "@/schemas/mcp-readiness";
import { authNameValid, authUsesName, installedAuthName, mcpInstallationSchema, mcpPermissionsSchema, mcpTemplateSchema } from "@/schemas/mcp";
import type { AuthenticatedSession } from "@/types/auth";
import type { McpAccessGrant, McpInstallationView, McpOAuthView, McpRuleAccess } from "@/types/mcp";

function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error("VALIDATION");
  return parsed.data;
}

type LoginRow = { status: string; scope: string; needsScope: string; expiresAt: Date | null; connectedAt: Date };

export function loginView(login: LoginRow | null): McpOAuthView | null {
  if (!login) return null;
  return {
    status: login.status === "active" ? "active" : "expired",
    scope: login.scope,
    needsScope: login.needsScope,
    expiresAt: login.expiresAt?.toISOString() ?? null,
    connectedAt: login.connectedAt.toISOString(),
  };
}

export function installationViews(
  rows: {
    id: string;
    orgId: string | null;
    enabled: boolean;
    baseUrl: string;
    authType: string;
    authHeader: string;
    authSecret: string;
    org: { alias: string } | null;
    oauthLogin?: LoginRow | null;
  }[],
  companyId: string | null,
): McpInstallationView[] {
  const primary = new Map<string, (typeof rows)[number] & { orgId: string }>();
  for (const row of rows) {
    if (row.orgId && (!companyId || row.orgId === companyId) && !primary.has(row.orgId)) primary.set(row.orgId, { ...row, orgId: row.orgId });
  }
  return [...primary.values()]
    .sort((a, b) => (a.org?.alias || a.orgId).localeCompare(b.org?.alias || b.orgId))
    .map((row) => ({
      id: row.id,
      orgId: row.orgId,
      orgLabel: row.org?.alias || row.orgId,
      enabled: row.enabled,
      baseUrl: row.baseUrl,
      authType: installAuthTypeOf(row.authType),
      authHeader: row.authHeader,
      hasSecret: Boolean(row.authSecret),
      oauth: row.authType === "oauth" ? loginView(row.oauthLogin ?? null) : null,
    }));
}

export async function saveMcpPermissions(raw: unknown) {
  const session = await requireMcpManager();
  const input = parse(mcpPermissionsSchema, raw);
  const server = await db.orm.public.McpServer.where({ id: input.serverId }).select("id", "tools", "toolActions").first();
  if (!server) throw new Error("NOT_FOUND");
  const known = new Set(toolSpecs(server.tools).map((tool) => tool.name));
  const toolActions = Object.fromEntries(Object.entries(input.toolActions).filter(([name]) => known.has(name)));
  const saved = await db.orm.public.McpServer.where({ id: server.id })
    .select("id")
    .update({ toolActions: toolActions as JsonValue });
  if (!saved) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.permissions",
    objectType: "mcp_server",
    objectId: server.id,
    before: { toolActions: toolActionsOf(server.toolActions) },
    after: { toolActions },
  });
  return { serverId: server.id };
}

export async function setMcpTemplate(raw: unknown) {
  const session = await requireMcpManager();
  const input = parse(mcpTemplateSchema, raw);
  const server = await db.orm.public.McpServer.where({ id: input.id }).select("id", "template", "kind").first();
  if (!server) throw new Error("NOT_FOUND");
  if (input.template && (server.kind === "media" || server.kind === "knowledge")) throw new Error("VALIDATION");
  const saved = await db.orm.public.McpServer.where({ id: server.id }).select("id").update({ template: input.template });
  if (!saved) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.template",
    objectType: "mcp_server",
    objectId: server.id,
    before: { template: server.template },
    after: { template: input.template },
  });
  return { serverId: server.id };
}

async function requireCompanyRuleEditor(session: AuthenticatedSession, company: string | null, orgId: string, serverId: string): Promise<void> {
  if ((await mcpRuleCompany(session, orgId)) !== orgId) throw new AuthError("FORBIDDEN");
  if (!company) return;
  const visible = await db.orm.public.McpServer.where({ id: serverId }).where(visibleToCompany(company)).select("id").first();
  if (!visible) throw new Error("NOT_FOUND");
}

type CompanyRuleChange = { before: McpAccessGrant | null; after: McpAccessGrant | null };

async function companyRuleChange(
  serverId: string,
  orgId: string,
  access: McpRuleAccess,
  tools: readonly { name: string }[],
): Promise<CompanyRuleChange> {
  const current = await db.orm.public.McpAssignment.where({ serverId, orgId }).select("access", "extraTools", "blockedTools").first();
  const before = current
    ? { access: ruleAccessOf(current.access), extraTools: asStringArray(current.extraTools), blockedTools: asStringArray(current.blockedTools) }
    : null;
  const known = new Set(tools.map((tool) => tool.name));
  const after = cleanGrant({ access, extraTools: before?.extraTools ?? [], blockedTools: before?.blockedTools ?? [] }, known);
  return { before, after };
}

export async function saveMcpInstallation(raw: unknown) {
  const session = await requireActor();
  const company = companyOf(session);
  if (!mcpAccess(session, company).canInstall) throw new AuthError("FORBIDDEN");
  const input = parse(mcpInstallationSchema, raw);
  const { companyAccess } = parse(mcpInstallationAccessSchema, raw);
  if (company && company !== input.orgId) throw new AuthError("FORBIDDEN");
  if (companyAccess !== undefined) await requireCompanyRuleEditor(session, company, input.orgId, input.serverId);
  const server = await db.orm.public.McpServer.where({ id: input.serverId })
    .select("id", "template", "internal", "kind", "authType", "authHeader", "oauthGrant", "tools")
    .first();
  if (!server) throw new Error("NOT_FOUND");
  if (!server.template || server.kind === "media" || server.kind === "knowledge") throw new Error("VALIDATION");
  if (input.authType === "oauth" && !installationOAuthAllowed(server)) throw new Error("VALIDATION");
  if (input.baseUrl) {
    const verdict = checkServerUrl(input.baseUrl, server.internal);
    if (!verdict.ok) throw new Error(verdict.code);
  }
  const authHeader = authUsesName(input.authType) ? input.authHeader : "";
  if (!authNameValid(input.authType, authHeader || installedAuthName(input.authType, "", server))) {
    throw new Error("VALIDATION");
  }
  const previous = await primaryCompanyInstance(input.serverId, input.orgId);
  if (previous?.authType === "oauth" && input.authType !== "oauth") {
    await revokeAndForget({ serverId: input.serverId, installationId: previous.id }, server.internal);
  }
  let authSecret = previous && previous.authType === input.authType ? previous.authSecret : "";
  if (input.authType === "none" || input.authType === "oauth") authSecret = "";
  else if (input.secret.trim()) authSecret = seal(input.secret.trim());
  if (input.enabled && input.authType !== "none" && input.authType !== "oauth" && !authSecret) throw new Error("MCP_SECRET_REQUIRED");
  const settings = { enabled: input.enabled, baseUrl: input.baseUrl, authType: input.authType, authHeader, authSecret };
  const rule = companyAccess === undefined ? null : await companyRuleChange(input.serverId, input.orgId, companyAccess, toolSpecs(server.tools));
  const org = await db.orm.public.Organization.where({ id: input.orgId }).select("alias").first();
  if (!org) throw new Error("ORG_NOT_FOUND");
  await withSerializableRetry(async (tx) => {
    const primary = await primaryCompanyInstance(input.serverId, input.orgId, tx);
    if (primary) await tx.orm.public.McpInstallation.where({ id: primary.id }).updateAndCount(settings);
    else await insertInstance({ serverId: input.serverId, orgId: input.orgId, name: org.alias, description: "", ...settings }, undefined, tx, 1);
    if (rule) {
      await tx.orm.public.McpAssignment.where({ serverId: input.serverId, orgId: input.orgId }).deleteAndCount();
      if (rule.after)
        await tx.orm.public.McpAssignment.createAndCount([assignmentData(input.serverId, { scope: "org", id: input.orgId, ...rule.after })]);
    }
  });
  await writeAudit({
    actor: session.user.id,
    action: "mcp_installation.save",
    objectType: "mcp_server",
    objectId: input.serverId,
    after: { orgId: input.orgId, enabled: input.enabled, authType: input.authType, hosted: server.kind === "hosted" },
  });
  if (rule) {
    await writeAudit({
      actor: session.user.id,
      action: "mcp_server.company_access",
      objectType: "mcp_server",
      objectId: input.serverId,
      before: { orgId: input.orgId, access: rule.before?.access ?? "inherit" },
      after: {
        orgId: input.orgId,
        access: rule.after?.access ?? "inherit",
        extraTools: rule.after?.extraTools ?? [],
        blockedTools: rule.after?.blockedTools ?? [],
      },
    });
  }
  return { serverId: input.serverId, orgId: input.orgId };
}
