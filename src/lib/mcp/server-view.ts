import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";
import type { ResultType } from "@/lib/db/types";
import { companyOf } from "@/lib/auth/scope";
import { asStringArray } from "@/lib/gateway/core";
import { assignmentViews, mcpAssignmentRules } from "@/lib/mcp/assignments";
import { mcpAccess } from "@/lib/mcp/scope";
import { installationViews, loginView } from "@/lib/mcp/catalog";
import { eraOf, toolSpecs } from "@/lib/mcp/client";
import { defaultAccessOf, toolActionsOf } from "@/lib/mcp/resolve";
import { serverKindOf, serverRecord } from "@/lib/mcp/toolset";

import type { AuthenticatedSession } from "@/types/auth";
import type { McpKnowledgeSpec, McpKnowledgeView, McpOAuthView, McpServerStatus, McpServerView } from "@/types/mcp";

export function serverRows(q: Queryable = db) {
  return q.orm.public.McpServer.select(
    "id",
    "name",
    "description",
    "url",
    "transport",
    "protocolVersion",
    "kind",
    "spec",
    "authType",
    "authHeader",
    "authSecret",
    "oauthGrant",
    "oauthClientId",
    "oauthScopes",
    "internal",
    "enabled",
    "global",
    "globalAccess",
    "template",
    "toolsRestricted",
    "allowedTools",
    "tools",
    "toolActions",
    "refreshedAt",
    "lastError",
    "updatedAt",
  )
    .include("assignments", (assignments) => assignments.with(mcpAssignmentRules))
    .include("installations", (installations) =>
      installations
        .select("id", "orgId", "enabled", "baseUrl", "authType", "authHeader", "authSecret")
        .include("org", (org) => org.select("alias"))
        .include("oauthLogin", (login) => login.select("status", "scope", "needsScope", "expiresAt", "connectedAt", "issuer", "client"))
        .orderBy((installation) => installation.org.alias.asc()),
    )
    .include("oauthLogin", (login) => login.select("status", "scope", "needsScope", "expiresAt", "connectedAt", "issuer", "client"));
}

export type ServerRow = ResultType<ReturnType<typeof serverRows>>;

function needsSignIn(row: Pick<ServerRow, "authType" | "oauthGrant" | "lastError" | "oauthLogin">): boolean {
  if (row.authType !== "oauth") return false;
  if (row.lastError === "MCP_AUTH_REQUIRED") return true;
  return row.oauthGrant !== "client_credentials" && row.oauthLogin?.status !== "active";
}

function companyLogin(row: ServerRow, companyId: string | null) {
  if (!companyId || !row.template) return null;
  const installation = row.installations.find((item) => item.orgId === companyId);
  return installation?.authType === "oauth" ? { status: installation.oauthLogin?.status ?? "" } : null;
}

function statusOf(row: ServerRow, companyId: string | null = null): McpServerStatus {
  if (!row.enabled) return "disabled";
  const company = companyLogin(row, companyId);
  if (company ? company.status !== "active" : needsSignIn(row)) return "signin";
  if (row.lastError) return "error";
  return row.refreshedAt ? "connected" : "unchecked";
}

function shownUrl(url: string): string {
  const origin = URL.canParse(url) ? new URL(url).origin : "";
  return origin === "null" ? "" : origin;
}

function oauthView(row: ServerRow): McpOAuthView | null {
  if (row.authType !== "oauth") return null;
  return loginView(row.oauthLogin);
}

function knowledgeView(spec: McpKnowledgeSpec, canManage: boolean): McpKnowledgeView {
  const allStores = spec.storeIds === "all";
  return {
    allStores,
    storeIds: allStores || !canManage ? [] : [...spec.storeIds],
    maxResults: spec.maxResults,
    allowRead: spec.allowRead,
  };
}

export function viewOf(row: ServerRow, canManage = true, companyId: string | null = null): McpServerView {
  const record = serverRecord(row);
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    url: record.kind === "media" || record.kind === "knowledge" ? "" : canManage ? row.url : shownUrl(row.url),
    authType: record.authType,
    authHeader: row.authHeader,
    hasSecret: Boolean(row.authSecret),
    oauthGrant: record.oauthGrant,
    oauthClientId: canManage ? row.oauthClientId : "",
    oauthScopes: row.oauthScopes,
    oauth: oauthView(row),
    internal: row.internal,
    kind: serverKindOf(row.kind),
    media: record.kind === "media" ? record.media : null,
    knowledge: record.kind === "knowledge" ? knowledgeView(record.knowledge, canManage) : null,
    enabled: row.enabled,
    global: row.global,
    defaultAccess: defaultAccessOf(row),
    template: row.template,
    toolsRestricted: row.toolsRestricted,
    allowedTools: asStringArray(row.allowedTools),
    tools: toolSpecs(row.tools),
    toolActions: toolActionsOf(row.toolActions),
    installations: installationViews(row.installations, companyId),
    transport: record.transport,
    protocolVersion: row.protocolVersion,
    era: eraOf(record),
    refreshedAt: row.refreshedAt?.toISOString() ?? null,
    lastError: row.lastError,
    status: statusOf(row, companyId),
    assignments: assignmentViews(
      companyId
        ? row.assignments.filter(
            (assignment) =>
              assignment.orgId === companyId ||
              assignment.team?.orgId === companyId ||
              assignment.project?.orgId === companyId ||
              assignment.member?.orgId === companyId ||
              assignment.key?.orgId === companyId,
          )
        : row.assignments,
    ),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function scopedView(row: ServerRow, session: AuthenticatedSession): McpServerView {
  const company = companyOf(session);
  return viewOf(row, mcpAccess(session, company).canManage, company);
}

export async function loadRow(id: string): Promise<ServerRow> {
  const row = await serverRows().where({ id }).first();

  if (!row) throw new Error("NOT_FOUND");
  return row;
}

export function auditShape(
  row: Pick<
    ServerRow,
    | "name"
    | "url"
    | "authType"
    | "authHeader"
    | "authSecret"
    | "oauthGrant"
    | "oauthClientId"
    | "oauthScopes"
    | "internal"
    | "enabled"
    | "global"
    | "globalAccess"
    | "toolsRestricted"
    | "allowedTools"
  >,
) {
  return {
    name: row.name,
    url: row.url,
    authType: row.authType,
    authHeader: row.authHeader,
    hasSecret: Boolean(row.authSecret),
    oauthGrant: row.oauthGrant,
    oauthClientId: row.oauthClientId,
    oauthScopes: row.oauthScopes,
    internal: row.internal,
    enabled: row.enabled,
    defaultAccess: defaultAccessOf(row),
    toolsRestricted: row.toolsRestricted,
    allowedTools: row.allowedTools,
  };
}
