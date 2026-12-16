import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";
import type { ResultType } from "@/lib/db/types";
import { companyOf } from "@/lib/auth/scope";
import { asStringArray } from "@/lib/gateway/core";
import { assignmentViews, holderOrg, mcpSharedRules } from "@/lib/mcp/assignments";
import { mcpAccess, seesMcp, visibleToCompany } from "@/lib/mcp/scope";
import { installationViews, loginView } from "@/lib/mcp/catalog";
import { offersDefaultInstance } from "@/lib/mcp/default-instance";
import { instanceCount } from "@/lib/mcp/instance-count";
import { eraOf, toolSpecs } from "@/lib/mcp/client";
import { defaultAccessOf, toolActionsOf } from "@/lib/mcp/resolve";
import {
  credentialFallbackOf,
  credentialModeOf,
  installableMode,
  installAuthTypeOf,
  serverKindOf,
  serverRecord,
} from "@/lib/mcp/toolset";

import type { AuthenticatedSession } from "@/types/auth";
import type {
  HostedSpec,
  HostedVerification,
  McpCredentialFallback,
  McpInstallationStatusView,
  McpKnowledgeSpec,
  McpKnowledgeView,
  McpOAuthView,
  McpPersonalCredentialView,
  McpServerStatus,
  McpServerView,
} from "@/types/mcp";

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
    "credentialMode",
    "credentialFallback",
    "toolsRestricted",
    "allowedTools",
    "tools",
    "toolActions",
    "refreshedAt",
    "lastError",
    "updatedAt",
  )
    .include("assignments", (assignments) => assignments.with(mcpSharedRules))
    .include("installations", (installations) =>
      installations
        .select("id", "orgId", "name", "slug", "enabled", "baseUrl", "authType", "authHeader", "authSecret", "lastError", "checkedAt")
        .include("org", (org) => org.select("alias"))
        .include("oauthLogin", (login) => login.select("status", "scope", "needsScope", "expiresAt", "connectedAt", "issuer", "client"))
        .orderBy([(installation) => installation.createdAt.asc(), (installation) => installation.id.asc()]),
    )
    .include("userCredentials", (credentials) =>
      credentials
        .select("id", "userId", "memberId", "instanceKey", "enabled", "authType", "authHeader", "authSecret", "lastError", "checkedAt")
        .include("oauthLogin", (login) => login.select("status", "scope", "needsScope", "expiresAt", "connectedAt", "issuer", "client")),
    )
    .include("oauthLogin", (login) => login.select("status", "scope", "needsScope", "expiresAt", "connectedAt", "issuer", "client"));
}

export type ServerRow = ResultType<ReturnType<typeof serverRows>>;

type UserCredentialRow = ServerRow["userCredentials"][number];

function credentialActive(cred: Pick<UserCredentialRow, "enabled" | "authType" | "authSecret" | "oauthLogin">): boolean {
  if (!cred.enabled) return false;
  if (cred.authType === "oauth") return cred.oauthLogin?.status === "active";
  return cred.authType === "none" || Boolean(cred.authSecret);
}

function personalCredentialView(
  credentials: readonly UserCredentialRow[] | undefined,
  viewerUserId: string | null,
): McpPersonalCredentialView | null {
  if (!viewerUserId || !credentials?.length) return null;
  const own = credentials.find((cred) => cred.userId === viewerUserId && cred.instanceKey === "");
  if (!own) return null;
  return {
    id: own.id,
    authType: installAuthTypeOf(own.authType),
    authHeader: own.authHeader,
    hasSecret: Boolean(own.authSecret),
    enabled: own.enabled,
    oauth: own.authType === "oauth" ? loginView(own.oauthLogin ?? null) : null,
    lastError: own.lastError,
    checkedAt: own.checkedAt?.toISOString() ?? null,
  };
}

function installationStatusViews(row: ServerRow, companyId: string | null): McpInstallationStatusView[] {
  const checks = new Map(row.installations.map((item) => [item.id, item]));
  return installationViews(row.installations, companyId).map((view) => {
    const check = checks.get(view.id);
    return { ...view, lastError: check?.lastError ?? "", checkedAt: check?.checkedAt?.toISOString() ?? null };
  });
}

function needsSignIn(row: Pick<ServerRow, "authType" | "oauthGrant" | "lastError" | "oauthLogin">): boolean {
  if (row.authType !== "oauth") return false;
  if (row.lastError === "MCP_AUTH_REQUIRED") return true;
  return row.oauthGrant !== "client_credentials" && row.oauthLogin?.status !== "active";
}

function companyLogin(row: ServerRow, companyId: string | null) {
  if (!companyId || credentialModeOf(row) !== "company") return null;
  const installation = row.installations.find((item) => item.orgId === companyId);
  return installation?.authType === "oauth" ? { status: installation.oauthLogin?.status ?? "" } : null;
}

function installationActive(row: ServerRow, companyId: string | null): boolean {
  if (!companyId) return false;
  const installation = row.installations.find((item) => item.orgId === companyId);
  if (!installation?.enabled) return false;
  if (installation.authType === "oauth") return installation.oauthLogin?.status === "active";
  return installation.authType === "none" || Boolean(installation.authSecret);
}

function ownCredentialReaches(row: ServerRow, fallback: McpCredentialFallback, companyId: string | null): boolean {
  if (offersDefaultInstance("person", fallback)) return true;
  return Boolean(companyId && row.installations.some((item) => item.orgId === companyId && item.enabled));
}

function statusOf(row: ServerRow, companyId: string | null = null, viewerUserId: string | null = null): McpServerStatus {
  if (!row.enabled) return "disabled";
  const mode = credentialModeOf(row);
  if (mode === "person") {
    const fallback = credentialFallbackOf(row.credentialFallback);
    const own = viewerUserId ? (row.userCredentials ?? []).find((cred) => cred.userId === viewerUserId && cred.instanceKey === "") : undefined;
    if (own && credentialActive(own) && ownCredentialReaches(row, fallback, companyId)) return "connected";
    if (fallback === "company" && installationActive(row, companyId)) return "connected";
    if (fallback === "shared" && !needsSignIn(row)) {
      if (row.lastError) return "error";
      if (row.refreshedAt) return "connected";
    }
    return "signin";
  }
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

export function verificationOf(spec: HostedSpec): Record<string, HostedVerification> {
  return Object.fromEntries(spec.tools.flatMap((tool) => (tool.verification ? [[tool.name, tool.verification]] : [])));
}

export function viewOf(
  row: ServerRow,
  canManage = true,
  companyId: string | null = null,
  viewerUserId: string | null = null,
  canRead = true,
): McpServerView {
  const record = serverRecord(row);
  const credentialMode = credentialModeOf(row);
  const credentialFallback = credentialMode === "person" ? credentialFallbackOf(row.credentialFallback) : "none";
  const credentials = row.userCredentials ?? [];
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
    template: installableMode(credentialMode, credentialFallback),
    credentialMode,
    credentialFallback,
    myCredential: personalCredentialView(credentials, viewerUserId),
    personalConnectionCount: canRead ? credentials.filter(credentialActive).length : 0,
    toolsRestricted: row.toolsRestricted,
    allowedTools: asStringArray(row.allowedTools),
    tools: toolSpecs(row.tools),
    toolActions: toolActionsOf(row.toolActions),
    ...(record.kind === "hosted" && canManage ? { toolVerification: verificationOf(record.spec) } : {}),
    installations: canRead ? installationStatusViews(row, companyId) : [],
    instanceCount: instanceCount(row.installations, companyId, canRead),
    transport: record.transport,
    protocolVersion: row.protocolVersion,
    era: eraOf(record),
    refreshedAt: row.refreshedAt?.toISOString() ?? null,
    lastError: row.lastError,
    status: statusOf(row, companyId, viewerUserId),
    assignments: canRead
      ? assignmentViews(
          companyId ? row.assignments.filter((assignment) => holderOrg(assignment) === companyId) : row.assignments,
        )
      : [],
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function scopedView(row: ServerRow, session: AuthenticatedSession, ruleCompany?: string | null): McpServerView {
  const company = ruleCompany ?? companyOf(session);
  const access = mcpAccess(session, company);
  return viewOf(row, access.canManage, company, session.user.id, seesMcp(session));
}

export async function loadRow(id: string): Promise<ServerRow> {
  const row = await serverRows().where({ id }).first();

  if (!row) throw new Error("NOT_FOUND");
  return row;
}

export async function loadVisibleRow(id: string, company: string | null): Promise<ServerRow> {
  const query = company ? serverRows().where({ id }).where(visibleToCompany(company)) : serverRows().where({ id });
  const row = await query.first();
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
    | "credentialMode"
    | "credentialFallback"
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
    credentialMode: row.credentialMode,
    credentialFallback: row.credentialFallback,
    toolsRestricted: row.toolsRestricted,
    allowedTools: row.allowedTools,
  };
}
