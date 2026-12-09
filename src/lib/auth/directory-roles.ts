import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";
import { atomic } from "@/lib/db/sql";
import { writeAudit } from "@/lib/audit";
import { oidcIsReady } from "@/lib/auth/oidc";
import { appRoleTemplates, mappedRoleId, providerName } from "@/lib/auth/oidc-presets";
import { listProviders, providerReady, storedLinkResolver } from "@/lib/auth/identity-providers";
import { currentLocalSignInPolicy, providerLinkedUserIds } from "@/lib/auth/local-sign-in";
import { templateRoleId } from "@/lib/auth/roles";
import { securityEvent } from "@/lib/auth/security-events";
import { getEnterprise, normalizeOidc } from "@/lib/settings/enterprise";
import type { LocalSignInPolicy, OidcSettings } from "@/types/auth";
import type { ProviderSettings, ScimScope } from "@/types/identity-providers";

type DirectoryUser = { id: string; isOwner: boolean; roleId: string | null };
type GroupSource = { id: string; orgId: string | null } | null;

export async function scimGroupValues(userId: string, source: GroupSource = null): Promise<string[]> {
  const rows = await db.orm.public.ScimGroupMember.where({ userId })
    .select("groupId")
    .include("group", (group) => group.select("displayName", "externalId", "providerId"))
    .all();
  return rows
    .flatMap((row) => (row.group && groupCounts(row.group.providerId, source) ? [row.group] : []))
    .flatMap((group) => [group.displayName, group.externalId ?? ""])
    .filter(Boolean);
}

function groupCounts(groupProviderId: string | null, source: GroupSource): boolean {
  if (!source) return true;
  if (groupProviderId === source.id) return true;
  return groupProviderId === null && source.orgId === null;
}

async function existingRoleId(id: string | null): Promise<string | null> {
  if (!id) return null;
  const role = await db.orm.public.Role.where({ id }).select("id").first();
  return role?.id ?? null;
}

async function appRoleTemplateId(appRoles: readonly string[] | null): Promise<string | null> {
  const keys = appRoleTemplates(appRoles ?? []);
  if (!keys.length) return null;
  const roles = await db.orm.public.Role.where((role) => role.templateKey.in(keys))
    .select("id", "templateKey")
    .all();
  return keys.map((key) => roles.find((role) => role.templateKey === key)?.id).find(Boolean) ?? null;
}

export async function directoryRoleId(
  oidc: OidcSettings,
  values: readonly string[],
  appRoles: readonly string[] | null = null,
): Promise<string | null> {
  return (
    (await existingRoleId(mappedRoleId(oidc.role_mappings, values))) ??
    (await appRoleTemplateId(appRoles)) ??
    (await existingRoleId(oidc.default_role_id)) ??
    (appRoles === null ? templateRoleId("viewer") : null)
  );
}

export function roleProvider(oidc: OidcSettings): string | null {
  if (!oidc.app_roles || !oidcIsReady(oidc)) return null;
  return providerName(oidc) || null;
}

function roleProviderOf(provider: ProviderSettings): string | null {
  if (!provider.app_roles || !providerReady(provider)) return null;
  return providerName(provider) || null;
}

export async function appRoleManagers(
  userIds?: readonly string[],
  providers?: readonly ProviderSettings[],
): Promise<Map<string, string>> {
  if (userIds && !userIds.length) return new Map();
  const known = providers ?? (await listProviders());
  if (!known.some(roleProviderOf)) return new Map();
  const identities = db.orm.public.UserIdentity.where({ appRoles: true });
  const scoped = userIds ? identities.where((identity) => identity.userId.in([...userIds])) : identities;
  const rows = await scoped.select("userId", "providerId", "issuer").all();
  const resolve = await storedLinkResolver(known);
  const managers = new Map<string, string>();
  for (const row of rows) {
    const provider = resolve(row);
    const name = provider ? roleProviderOf(provider) : null;
    if (name && !managers.has(row.userId)) managers.set(row.userId, name);
  }
  return managers;
}

export async function appRoleManagedUserIds(userIds?: readonly string[]): Promise<Set<string>> {
  return new Set((await appRoleManagers(userIds)).keys());
}

export async function directoryManagement(userIds?: readonly string[]): Promise<{
  managedBy: Map<string, string>;
  policy: LocalSignInPolicy;
  linked: Set<string>;
}> {
  const providers = await listProviders();
  const policy = await currentLocalSignInPolicy(providers);
  const [managedBy, linked] = await Promise.all([
    appRoleManagers(userIds, providers),
    providerLinkedUserIds(policy, userIds),
  ]);
  return { managedBy, policy, linked };
}

export async function directoryOrgId(oidc: OidcSettings): Promise<string | null> {
  if (!oidc.default_org_id) return null;
  const org = await db.orm.public.Organization.where({ id: oidc.default_org_id }).select("id").first();
  return org?.id ?? null;
}

export async function syncDirectoryRole(
  user: DirectoryUser,
  values: readonly string[],
  oidc: OidcSettings,
  actor: string,
  ipAddress: string | null,
  appRoles: readonly string[] | null = null,
): Promise<string | null> {
  if (user.isOwner || (!oidc.role_mappings.length && appRoles === null)) return user.roleId;
  return applyDirectoryRole(user, await directoryRoleId(oidc, values, appRoles), actor, ipAddress);
}

export async function writeDirectoryRole(
  q: Queryable,
  userId: string,
  roleId: string | null,
  actor: string,
  ipAddress: string | null,
): Promise<void> {
  const changed = await atomic.increment(q, "User", { id: userId, isOwner: false }, { revision: 1 }, { roleId });
  if (!changed) throw new Error("USER_NOT_FOUND");
  await q.orm.public.UserSecurityEvent.create({ userId, ...securityEvent(actor, "role.changed", ipAddress) });
}

export async function applyDirectoryRole(
  user: DirectoryUser,
  roleId: string | null,
  actor: string,
  ipAddress: string | null,
): Promise<string | null> {
  if (user.isOwner || !roleId || roleId === user.roleId) return user.roleId;
  await db.transaction((tx) => writeDirectoryRole(tx, user.id, roleId, actor, ipAddress));
  await writeAudit({
    actor,
    action: "user.role_synced",
    objectType: "user",
    objectId: user.id,
    before: { roleId: user.roleId },
    after: { roleId },
  });
  return roleId;
}

export async function scopeDirectorySettings(scope: ScimScope): Promise<OidcSettings> {
  return scope.settings ?? normalizeOidc((await getEnterprise()).oidc);
}

export async function syncScimRoles(userIds: readonly string[], ipAddress: string | null, scope: ScimScope): Promise<void> {
  if (!userIds.length) return;
  const oidc = await scopeDirectorySettings(scope);
  if (!oidc.role_mappings.length) return;
  const candidates = db.orm.public.User.where((user) => user.id.in([...new Set(userIds)]));
  const users = await (scope.orgId ? candidates.where({ orgId: scope.orgId }) : candidates)
    .select("id", "isOwner", "roleId")
    .all();
  const managed = await appRoleManagedUserIds(users.map((user) => user.id));
  const source = scope.settings ? { id: scope.settings.id, orgId: scope.settings.orgId } : null;
  for (const user of users) {
    if (managed.has(user.id)) continue;
    await syncDirectoryRole(user, await scimGroupValues(user.id, source), oidc, "scim", ipAddress);
  }
}
