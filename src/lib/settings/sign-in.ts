import "server-only";

import db, { type Tx } from "@/lib/db/prisma";
import { isUniqueViolation } from "@/lib/db/errors";
import { withSerializableRetry } from "@/lib/db/serializable";
import { arrays } from "@/lib/db/sql";
import type { Row } from "@/lib/db/types";
import { parseAuthInput } from "@/lib/auth/errors";
import { assertCanGrant, canGrant, grantActor } from "@/lib/auth/grants";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { readAppRolesCheck } from "@/lib/auth/app-roles-check";
import {
  providerReady,
  providersAdopted,
  providerSettings,
  storedDomains,
  storedRoleMappings,
} from "@/lib/auth/identity-providers";
import { JWT_ALGORITHMS } from "@/lib/auth/jwks";
import {
  appRolesOffered,
  fetchOidcDiscovery,
  oidcBackchannelLogoutUrl,
  oidcCallbackUrl,
  OidcDiscoveryError,
  oidcFailureFields,
  resetOidcCache,
  tokenAuthMethod,
} from "@/lib/auth/oidc";
import { trimIssuer } from "@/lib/auth/oidc-presets";
import { hasPerm, permissionList, permissions, PERMISSIONS } from "@/lib/auth/permissions";
import { roleOptions } from "@/lib/auth/roles";
import { forgetLegacyScimHash, legacyScimTokenSet, mintScimToken, revokeLegacyScimToken } from "@/lib/auth/scim";
import { requireStepUp } from "@/lib/auth/second-factor";
import { securityEvent } from "@/lib/auth/security-events";
import { writeAudit } from "@/lib/audit";
import { seal } from "@/lib/crypto";
import { env } from "@/lib/env";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { stepUpSchema } from "@/schemas/auth";
import {
  appRolesModeSchema,
  identityProviderRefSchema,
  identityProviderSchema,
  identityProviderToggleSchema,
  identityProviderUpdateSchema,
  issuerCheckSchema,
  scimTokenRequestSchema,
} from "@/schemas/settings";
import type { AuthenticatedSession } from "@/types/auth";
import type {
  IdentityProviderInput,
  IdentityProviderView,
  ScimTokenIssued,
  SignInSettingsView,
} from "@/types/identity-providers";
import type { IssuerCheck } from "@/types/settings";

type ProviderRow = Row<"IdentityProvider">;
type ProviderCounts = { identities: number; ssoSessions: number; scimGroups: number };

const AUDIT_OBJECT = "identity_provider";

function auditable(row: ProviderRow) {
  return {
    slug: row.slug,
    name: row.name,
    preset: row.preset,
    issuer: row.issuer,
    clientId: row.clientId,
    clientSecretSet: Boolean(row.clientSecret),
    scopes: row.scopes,
    groupsClaim: row.groupsClaim,
    appRoles: row.appRoles,
    roleMappings: storedRoleMappings(row.roleMappings),
    defaultRoleId: row.defaultRoleId,
    defaultOrgId: row.defaultOrgId,
    orgId: row.orgId,
    domains: storedDomains(row.domains),
    showOnLogin: row.showOnLogin,
    enabled: row.enabled,
    ssoOnly: row.ssoOnly,
  };
}

async function providerRows(now: Date): Promise<(ProviderRow & ProviderCounts)[]> {
  return db.orm.public.IdentityProvider.include("identities", (identities) => identities.count())
    .include("ssoSessions", (sessions) =>
      sessions.where((row) => row.session.some((session) => session.expiresAt.gt(now))).count(),
    )
    .include("scimGroups", (groups) => groups.count())
    .orderBy([(row) => row.name.asc(), (row) => row.slug.asc()])
    .all();
}

async function providerView(row: ProviderRow & ProviderCounts, session: AuthenticatedSession): Promise<IdentityProviderView> {
  const settings = providerSettings(row);
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    preset: settings.provider,
    issuer: settings.issuer,
    clientId: settings.client_id,
    secretSource: settings.secretSource,
    scopes: settings.scopes,
    groupsClaim: settings.groups_claim,
    appRoles: row.appRoles,
    roleMappings: settings.role_mappings,
    defaultRoleId: row.defaultRoleId ?? "",
    defaultOrgId: row.defaultOrgId ?? "",
    orgId: row.orgId ?? "",
    domains: storedDomains(row.domains),
    showOnLogin: row.showOnLogin,
    enabled: row.enabled,
    ssoOnly: row.ssoOnly,
    ready: providerReady(settings),
    scimTokenSet: Boolean(row.scimTokenHash),
    scimTokenAt: row.scimTokenAt?.toISOString() ?? null,
    identities: row.identities,
    sessions: row.ssoSessions,
    scimGroups: row.scimGroups,
    appRolesCheck: await readAppRolesCheck(session.user.id, settings),
  };
}

async function view(session: AuthenticatedSession): Promise<SignInSettingsView> {
  const actor = grantActor(session);
  const canManage = hasPerm(session.permissions, PERMISSIONS.SETTINGS_MANAGE);
  const [rows, roles, orgs, legacyToken, adopted] = await Promise.all([
    providerRows(new Date()),
    roleOptions(actor),
    db.orm.public.Organization.select("id", "alias").orderBy((org) => org.alias.asc()).all(),
    legacyScimTokenSet(),
    providersAdopted(),
  ]);
  return {
    providers: await Promise.all(rows.map((row) => providerView(row, session))),
    callbackUrl: oidcCallbackUrl(),
    backchannelLogoutUrl: oidcBackchannelLogoutUrl(),
    scimUrl: `${env.NEXT_PUBLIC_APP_URL.replace(/\/+$/, "")}/scim/v2`,
    envSecretSet: Boolean(env.OIDC_CLIENT_SECRET),
    legacyScimToken: legacyToken && !adopted,
    roles,
    orgs,
    canManage,
    canManageScim: canManage && canGrant(actor, permissions),
  };
}

export async function loadSignInSettings() {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_READ);
  return view(session);
}

function parsed<T>(result: { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[] }[] } }): T {
  if (result.success) return result.data;
  const badUrl = result.error.issues.some((issue) => issue.path[0] === "issuer");
  throw new Error(badUrl ? "INVALID_URL" : "VALIDATION");
}

async function assertDirectoryTargets(input: IdentityProviderInput, session: AuthenticatedSession) {
  const roleIds = [...new Set([...input.role_mappings.map((mapping) => mapping.role_id), input.default_role_id])].filter(Boolean);
  const roles = roleIds.length
    ? await db.orm.public.Role.where((role) => role.id.in(roleIds)).select("permissions").all()
    : [];
  if (roles.length !== roleIds.length) throw new Error("ROLE_NOT_FOUND");
  const actor = grantActor(session);
  for (const role of roles) assertCanGrant(actor, permissionList(role.permissions));
  for (const orgId of [input.org_id, input.default_org_id].filter(Boolean)) {
    const org = await db.orm.public.Organization.where({ id: orgId }).select("id").first();
    if (!org) throw new Error("ORG_NOT_FOUND");
  }
}

async function offersAppRoles(issuer: string): Promise<boolean> {
  try {
    return appRolesOffered(await fetchOidcDiscovery(issuer));
  } catch (err) {
    logger.warn("settings.oidc_check_failed", { ...errorFields(err), ...oidcFailureFields(err) });
    return false;
  }
}

async function initialAppRoles(input: IdentityProviderInput): Promise<boolean> {
  if (input.role_fields_touched) return false;
  const linked = await db.orm.public.UserIdentity.where((identity) => identity.issuer.in([input.issuer, `${input.issuer}/`]))
    .select("id")
    .first();
  if (linked) return false;
  return offersAppRoles(input.issuer);
}

async function assertDomainsFree(tx: Tx, domains: readonly string[], exceptId: string | null): Promise<void> {
  if (!domains.length) return;
  const claimed = tx.orm.public.IdentityProvider.where((row, { fns }) => arrays.hasSome(fns, row.domains, domains));
  const taken = await (exceptId ? claimed.where((row) => row.id.neq(exceptId)) : claimed).select("id").first();
  if (taken) throw new Error("DOMAIN_TAKEN");
}

function providerFields(input: IdentityProviderInput) {
  return {
    slug: input.slug,
    name: input.name,
    preset: input.preset,
    issuer: trimIssuer(input.issuer),
    clientId: input.client_id,
    scopes: input.scopes,
    groupsClaim: input.groups_claim,
    roleMappings: input.role_mappings,
    defaultRoleId: input.default_role_id || null,
    defaultOrgId: input.org_id ? null : input.default_org_id || null,
    orgId: input.org_id || null,
    domains: [...new Set(input.domains)],
    showOnLogin: input.show_on_login,
    enabled: input.enabled,
    ssoOnly: input.sso_only,
  };
}

function storedSecret(input: IdentityProviderInput, previous: string | null): string | null {
  if (input.client_secret) return seal(input.client_secret);
  return input.clear_client_secret ? null : previous;
}

function assertSecretSource(orgId: string | null, secret: string | null): void {
  if (orgId && !secret) throw new Error("CLIENT_SECRET_REQUIRED");
}

function uniqueSlug(err: unknown): never {
  if (isUniqueViolation(err, "IdentityProvider_slug_key")) throw new Error("SLUG_TAKEN");
  throw err;
}

export async function createIdentityProvider(raw: unknown) {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_MANAGE);
  const input = parsed(identityProviderSchema.safeParse(raw));
  await assertDirectoryTargets(input, session);
  const fields = providerFields(input);
  const clientSecret = storedSecret(input, null);
  assertSecretSource(fields.orgId, clientSecret);
  const appRoles = await initialAppRoles(input);
  const row = await withSerializableRetry(async (tx) => {
    await assertDomainsFree(tx, fields.domains, null);
    return tx.orm.public.IdentityProvider.create({ ...fields, clientSecret, appRoles });
  }).catch(uniqueSlug);
  resetOidcCache();
  await writeAudit({
    actor: session.user.id,
    action: "identity_provider.create",
    objectType: AUDIT_OBJECT,
    objectId: row.id,
    after: auditable(row),
  });
  return view(session);
}

export async function updateIdentityProvider(raw: unknown) {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_MANAGE);
  const input = parsed(identityProviderUpdateSchema.safeParse(raw));
  await assertDirectoryTargets(input, session);
  const fields = providerFields(input);
  const { before, after } = await withSerializableRetry(async (tx) => {
    const current = await tx.orm.public.IdentityProvider.where({ id: input.id }).first();
    if (!current) throw new Error("NOT_FOUND");
    const clientSecret = storedSecret(input, current.clientSecret);
    assertSecretSource(fields.orgId, clientSecret);
    await assertDomainsFree(tx, fields.domains, current.id);
    const updated = await tx.orm.public.IdentityProvider.where({ id: current.id }).update({ ...fields, clientSecret });
    if (!updated) throw new Error("NOT_FOUND");
    return { before: current, after: updated };
  }).catch(uniqueSlug);
  resetOidcCache();
  await writeAudit({
    actor: session.user.id,
    action: "identity_provider.update",
    objectType: AUDIT_OBJECT,
    objectId: after.id,
    before: auditable(before),
    after: auditable(after),
  });
  return view(session);
}

export async function setIdentityProviderEnabled(raw: unknown) {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_MANAGE);
  const input = parsed(identityProviderToggleSchema.safeParse(raw));
  const updated = await db.orm.public.IdentityProvider.where({ id: input.id }).update({ enabled: input.enabled });
  if (!updated) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "identity_provider.enabled",
    objectType: AUDIT_OBJECT,
    objectId: updated.id,
    after: { enabled: input.enabled },
  });
  return view(session);
}

async function endProviderSessions(tx: Tx, providerId: string, ipAddress: string | null) {
  const rows = await tx.orm.public.SsoSession.where({ providerId })
    .select("sessionId")
    .include("session", (session) => session.select("userId"))
    .all();
  const sessionIds = rows.map((row) => row.sessionId);
  const ended = sessionIds.length
    ? await tx.orm.public.Session.where((session) => session.id.in(sessionIds)).deleteAndCount()
    : 0;
  const users = [...new Set(rows.flatMap((row) => (row.session ? [row.session.userId] : [])))];
  if (users.length) {
    await tx.orm.public.UserSecurityEvent.createAll(
      users.map((userId) => ({ userId, ...securityEvent("sso", "sessions.revoked", ipAddress) })),
    );
  }
  return ended;
}

export async function deleteIdentityProvider(raw: unknown) {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_MANAGE);
  const input = parsed(identityProviderRefSchema.safeParse(raw));
  const result = await withSerializableRetry(async (tx) => {
    const current = await tx.orm.public.IdentityProvider.where({ id: input.id })
      .include("scimGroups", (groups) => groups.count())
      .first();
    if (!current) throw new Error("NOT_FOUND");
    const endedSessions = await endProviderSessions(tx, current.id, session.ipAddress);
    const deleted = await tx.orm.public.IdentityProvider.where({ id: current.id }).deleteAndCount();
    if (!deleted) throw new Error("NOT_FOUND");
    return { current, endedSessions };
  });
  await forgetLegacyScimHash(result.current.scimTokenHash);
  resetOidcCache();
  await writeAudit({
    actor: session.user.id,
    action: "identity_provider.delete",
    objectType: AUDIT_OBJECT,
    objectId: result.current.id,
    before: auditable(result.current),
    after: { endedSessions: result.endedSessions, scimGroups: result.current.scimGroups },
  });
  return view(session);
}

export async function setAppRolesMode(raw: unknown) {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_MANAGE);
  const input = parsed(appRolesModeSchema.safeParse(raw));
  const row = await db.orm.public.IdentityProvider.where({ id: input.id }).first();
  if (!row) throw new Error("NOT_FOUND");
  const provider = providerSettings(row);
  if (input.on && !row.appRoles) {
    if (!providerReady(provider)) throw new Error("SSO_NOT_READY");
    resetOidcCache();
    if (!(await offersAppRoles(provider.issuer))) throw new Error("APP_ROLES_UNAVAILABLE");
    const check = await readAppRolesCheck(session.user.id, provider);
    if (check?.result !== "admin") throw new Error("APP_ROLES_CHECK_REQUIRED");
  }
  const updated = await db.orm.public.IdentityProvider.where({ id: row.id }).update({ appRoles: input.on });
  if (!updated) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "identity_provider.app_roles_mode",
    objectType: AUDIT_OBJECT,
    objectId: row.id,
    before: { appRoles: row.appRoles },
    after: { appRoles: input.on },
  });
  return view(session);
}

export async function checkOidcIssuer(raw: unknown): Promise<IssuerCheck> {
  await requirePlatformPermission(PERMISSIONS.SETTINGS_MANAGE);
  const result = issuerCheckSchema.safeParse(raw);
  if (!result.success) throw new Error("INVALID_URL");
  resetOidcCache();
  try {
    const disc = await fetchOidcDiscovery(result.data.issuer);
    const algorithms = disc.id_token_signing_alg_values_supported;
    return {
      ok: true,
      issuer: disc.issuer,
      usesTenantId: trimIssuer(disc.issuer) !== result.data.issuer,
      tokenAuth: tokenAuthMethod(disc.token_endpoint_auth_methods_supported),
      algorithms,
      supported: !algorithms.length || algorithms.some((alg) => JWT_ALGORITHMS.includes(alg)),
      appRoles: appRolesOffered(disc),
    };
  } catch (err) {
    logger.warn("settings.oidc_check_failed", { ...errorFields(err), ...oidcFailureFields(err) });
    return issuerFailure(err);
  }
}

function issuerFailure(err: unknown): IssuerCheck {
  if (!(err instanceof OidcDiscoveryError)) return { ok: false, reason: "unreachable" };
  return {
    ok: false,
    reason: err.reason,
    ...(err.status ? { status: err.status } : {}),
    ...(err.issuer ? { issuer: err.issuer } : {}),
  };
}

async function requireScimManager() {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_MANAGE);
  assertCanGrant(grantActor(session), permissions);
  return session;
}

async function scimTokenRequest(raw: unknown) {
  const session = await requireScimManager();
  const input = parsed(scimTokenRequestSchema.safeParse(raw));
  await requireStepUp(session.user.id, parseAuthInput(stepUpSchema, { code: input.code }).code);
  return { session, input };
}

export async function issueScimToken(raw: unknown): Promise<ScimTokenIssued> {
  const { session, input } = await scimTokenRequest(raw);
  const { token, hash } = mintScimToken();
  const previous = await withSerializableRetry(async (tx) => {
    const current = await tx.orm.public.IdentityProvider.where({ id: input.id }).select("id", "scimTokenHash").first();
    if (!current) throw new Error("NOT_FOUND");
    await tx.orm.public.IdentityProvider.where({ id: current.id }).update({ scimTokenHash: hash, scimTokenAt: new Date() });
    return current.scimTokenHash;
  });
  await forgetLegacyScimHash(previous);
  await writeAudit({
    actor: session.user.id,
    action: "identity_provider.scim_token_issued",
    objectType: AUDIT_OBJECT,
    objectId: input.id,
    after: { replaced: Boolean(previous) },
  });
  return { scimToken: token, view: await view(session) };
}

export async function revokeScimToken(raw: unknown) {
  const { session, input } = await scimTokenRequest(raw);
  const previous = await withSerializableRetry(async (tx) => {
    const current = await tx.orm.public.IdentityProvider.where({ id: input.id }).select("id", "scimTokenHash").first();
    if (!current) throw new Error("NOT_FOUND");
    await tx.orm.public.IdentityProvider.where({ id: current.id }).update({ scimTokenHash: null, scimTokenAt: null });
    return current.scimTokenHash;
  });
  await forgetLegacyScimHash(previous);
  await writeAudit({
    actor: session.user.id,
    action: "identity_provider.scim_token_revoked",
    objectType: AUDIT_OBJECT,
    objectId: input.id,
  });
  return view(session);
}

export async function revokeLegacyScim(raw: unknown) {
  const session = await requireScimManager();
  await requireStepUp(session.user.id, parseAuthInput(stepUpSchema, raw).code);
  if (await revokeLegacyScimToken()) {
    await writeAudit({ actor: session.user.id, action: "settings.scim_token_revoked", objectType: "scim", objectId: "scim" });
  }
  return view(session);
}
