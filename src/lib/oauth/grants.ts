import "server-only";
import db from "@/lib/db/prisma";
import { asStringArray } from "@/lib/gateway/core";
import { writeAudit } from "@/lib/audit";
import { AuthError } from "@/lib/auth/errors";
import { requireActor } from "@/lib/auth/guards";
import { recordSecurityEvent, userActor } from "@/lib/auth/security-events";
import { requestMeta } from "@/lib/auth/session";
import { companyOf } from "@/lib/auth/scope";
import { logger } from "@/lib/logging/logger";
import { mcpAccess } from "@/lib/mcp/scope";
import { MCP_RESOURCE_PATHS, issuer, resourceOf, resourceUrl, scopesOf } from "@/lib/oauth/config";
import { oauthSettings, storeOAuthSettings } from "@/lib/oauth/settings";
import { companyOAuthSchema, oauthIdSchema, oauthSettingsSchema } from "@/schemas/oauth";
import type { AuthenticatedSession } from "@/types/auth";
import type { OAuthAdminView, OAuthClientKind, OAuthClientView, OAuthGrantView, OAuthResource } from "@/types/oauth";

const MAX_LISTED = 500;

function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  return parsed.data;
}

function kindOf(value: string): OAuthClientKind {
  return value === "metadata" ? "metadata" : "dynamic";
}

function grantRows() {
  return db.orm.public.OAuthGrant.select("id", "clientId", "userId", "keyId", "resource", "scope", "createdAt", "lastUsedAt")
    .include("client", (client) => client.select("id", "name", "kind", "host"))
    .include("key", (key) => key.select("id", "keyAlias", "prefix", "orgId"))
    .include("user", (user) => user.select("id", "username"));
}

type GrantRow = Awaited<ReturnType<ReturnType<typeof grantRows>["all"]>>[number];

function grantView(row: GrantRow, withUser: boolean): OAuthGrantView {
  return {
    id: row.id,
    client: {
      id: row.clientId,
      name: row.client?.name ?? "",
      host: row.client ? (kindOf(row.client.kind) === "metadata" ? new URL(row.client.id).hostname : row.client.host) : "",
      kind: kindOf(row.client?.kind ?? ""),
    },
    key: { id: row.keyId, alias: row.key?.keyAlias ?? "", prefix: row.key?.prefix ?? "" },
    user: withUser && row.user ? { id: row.user.id, username: row.user.username } : null,
    resource: resourceOf(row.resource),
    scopes: scopesOf(row.scope),
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  };
}

export async function listOwnGrants(): Promise<{ grants: OAuthGrantView[] }> {
  const session = await requireActor();
  const rows = await grantRows()
    .where({ userId: session.user.id })
    .orderBy((grant) => grant.createdAt.desc())
    .limit(MAX_LISTED)
    .all();
  return { grants: rows.map((row) => grantView(row, false)) };
}

async function auditRevoke(session: AuthenticatedSession, row: GrantRow, action: string): Promise<void> {
  await writeAudit({
    actor: session.user.id,
    action,
    objectType: "oauth_grant",
    objectId: row.id,
    before: { clientId: row.clientId, userId: row.userId, keyId: row.keyId, resource: row.resource, scope: row.scope },
  });
  logger.info("oauth.grant_revoked", { grantId: row.id, clientId: row.clientId, by: session.user.id });
}

export async function revokeOwnGrant(raw: unknown): Promise<{ grants: OAuthGrantView[] }> {
  const session = await requireActor();
  const { id } = parse(oauthIdSchema, raw);
  const row = await grantRows().where({ id, userId: session.user.id }).first();
  if (!row) throw new Error("NOT_FOUND");
  const removed = await db.orm.public.OAuthGrant.where({ id, userId: session.user.id }).deleteAndCount();
  if (!removed) throw new Error("NOT_FOUND");
  await auditRevoke(session, row, "oauth.grant_revoke");
  await recordSecurityEvent(session.user.id, userActor(session.user.id), "oauth_app.revoked", (await requestMeta()).ipAddress);
  return listOwnGrants();
}

function adminScope(session: AuthenticatedSession) {
  const company = companyOf(session);
  const access = mcpAccess(session, company);
  if (!access.canInstall) throw new AuthError("FORBIDDEN");
  return { company, canManage: access.canManage };
}

async function adminGrants(company: string | null): Promise<OAuthGrantView[]> {
  const rows = await (company ? grantRows().where((grant) => grant.key.some({ orgId: company })) : grantRows())
    .orderBy((grant) => grant.createdAt.desc())
    .limit(MAX_LISTED)
    .all();
  return rows.map((row) => grantView(row, true));
}

async function adminClients(): Promise<OAuthClientView[]> {
  const rows = await db.orm.public.OAuthClient.select("id", "name", "kind", "host", "redirectUris", "revokedAt", "createdAt", "lastUsedAt")
    .orderBy((client) => client.createdAt.desc())
    .limit(MAX_LISTED)
    .all();
  const counts = await db.orm.public.OAuthGrant.groupBy("clientId").aggregate((aggregate) => ({ grants: aggregate.count() }));
  const byClient = new Map(counts.map((row) => [row.clientId, row.grants]));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    host: kindOf(row.kind) === "metadata" ? new URL(row.id).hostname : row.host,
    kind: kindOf(row.kind),
    redirectUris: asStringArray(row.redirectUris),
    grants: byClient.get(row.id) ?? 0,
    revoked: row.revokedAt !== null,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  }));
}

export async function loadOAuthAdmin(): Promise<OAuthAdminView> {
  const session = await requireActor();
  const { company, canManage } = adminScope(session);
  const orgs = company
    ? await db.orm.public.Organization.where({ id: company }).select("id", "alias", "oauthApps").all()
    : canManage
      ? await db.orm.public.Organization.select("id", "alias", "oauthApps").orderBy((org) => org.alias.asc()).limit(MAX_LISTED).all()
      : [];
  return {
    platform: !company,
    canManage,
    settings: await oauthSettings(),
    companies: orgs.map((org) => ({ id: org.id, alias: org.alias, enabled: org.oauthApps })),
    clients: canManage ? await adminClients() : [],
    grants: await adminGrants(company),
    discovery: {
      issuer: issuer(),
      resources: (Object.keys(MCP_RESOURCE_PATHS) as OAuthResource[]).map((resource) => ({ resource, url: resourceUrl(resource) })),
    },
  };
}

export async function revokeGrantAsAdmin(raw: unknown): Promise<OAuthAdminView> {
  const session = await requireActor();
  const { company } = adminScope(session);
  const { id } = parse(oauthIdSchema, raw);
  const scoped = company ? grantRows().where({ id }).where((grant) => grant.key.some({ orgId: company })) : grantRows().where({ id });
  const row = await scoped.first();
  if (!row) throw new Error("NOT_FOUND");
  const removed = await db.orm.public.OAuthGrant.where({ id: row.id }).deleteAndCount();
  if (!removed) throw new Error("NOT_FOUND");
  await auditRevoke(session, row, "oauth.grant_admin_revoke");
  return loadOAuthAdmin();
}

export async function revokeOAuthClient(raw: unknown): Promise<OAuthAdminView> {
  const session = await requireActor();
  const { canManage } = adminScope(session);
  if (!canManage) throw new AuthError("FORBIDDEN");
  const { id } = parse(oauthIdSchema, raw);
  const client = await db.orm.public.OAuthClient.where({ id }).select("id", "name", "kind", "revokedAt").first();
  if (!client) throw new Error("NOT_FOUND");
  const revoked = await db.transaction(async (tx) => {
    await tx.orm.public.OAuthClient.where({ id }).updateAndCount({ revokedAt: client.revokedAt ?? new Date() });
    await tx.orm.public.OAuthAuthorization.where({ clientId: id }).deleteAndCount();
    return tx.orm.public.OAuthGrant.where({ clientId: id }).deleteAndCount();
  });
  await writeAudit({
    actor: session.user.id,
    action: "oauth.client_revoke",
    objectType: "oauth_client",
    objectId: id,
    before: { name: client.name, kind: client.kind },
    after: { revokedGrants: revoked },
  });
  logger.info("oauth.client_revoked", { clientId: id, grants: revoked });
  return loadOAuthAdmin();
}

export async function saveOAuthSettings(raw: unknown): Promise<OAuthAdminView> {
  const session = await requireActor();
  const { canManage } = adminScope(session);
  if (!canManage) throw new AuthError("FORBIDDEN");
  const input = parse(oauthSettingsSchema, raw);
  const before = await oauthSettings();
  await storeOAuthSettings(input);
  await writeAudit({ actor: session.user.id, action: "oauth.settings", objectType: "setting", objectId: "oauth_server", before, after: input });
  return loadOAuthAdmin();
}

export async function setCompanyOAuthApps(raw: unknown): Promise<OAuthAdminView> {
  const session = await requireActor();
  const { company, canManage } = adminScope(session);
  const input = parse(companyOAuthSchema, raw);
  if (company ? company !== input.orgId : !canManage) throw new AuthError("FORBIDDEN");
  const updated = await db.orm.public.Organization.where({ id: input.orgId }).updateAndCount({ oauthApps: input.enabled });
  if (!updated) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "org.oauth_apps",
    objectType: "org",
    objectId: input.orgId,
    after: { enabled: input.enabled },
  });
  return loadOAuthAdmin();
}
