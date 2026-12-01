import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";
import { atomic } from "@/lib/db/sql";
import { writeAudit } from "@/lib/audit";
import { oidcIsReady } from "@/lib/auth/oidc";
import { appRoleTemplates, mappedRoleId, providerName } from "@/lib/auth/oidc-presets";
import { templateRoleId } from "@/lib/auth/roles";
import { securityEvent } from "@/lib/auth/security-events";
import { getEnterprise, normalizeOidc } from "@/lib/settings/enterprise";
import type { OidcSettings } from "@/types/auth";

type DirectoryUser = { id: string; isOwner: boolean; roleId: string | null };

export async function scimGroupValues(userId: string): Promise<string[]> {
  const rows = await db.orm.public.ScimGroupMember.where({ userId })
    .select("groupId")
    .include("group", (group) => group.select("displayName", "externalId"))
    .all();
  return rows.flatMap((row) => [row.group?.displayName ?? "", row.group?.externalId ?? ""]).filter(Boolean);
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

export async function appRoleManagedUserIds(oidc: OidcSettings, userIds?: readonly string[]): Promise<Set<string>> {
  if (!roleProvider(oidc)) return new Set();
  if (userIds && !userIds.length) return new Set();
  const issuers = [oidc.issuer, `${oidc.issuer}/`];
  const identities = db.orm.public.UserIdentity.where({ appRoles: true }).where((identity) => identity.issuer.in(issuers));
  const scoped = userIds ? identities.where((identity) => identity.userId.in([...userIds])) : identities;
  const rows = await scoped.select("userId").all();
  return new Set(rows.map((row) => row.userId));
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

export async function syncScimRoles(userIds: readonly string[], ipAddress: string | null): Promise<void> {
  if (!userIds.length) return;
  const oidc = normalizeOidc((await getEnterprise()).oidc);
  if (!oidc.role_mappings.length) return;
  const users = await db.orm.public.User.where((user) => user.id.in([...new Set(userIds)]))
    .select("id", "isOwner", "roleId")
    .all();
  const managed = await appRoleManagedUserIds(oidc, users.map((user) => user.id));
  for (const user of users) {
    if (managed.has(user.id)) continue;
    await syncDirectoryRole(user, await scimGroupValues(user.id), oidc, "scim", ipAddress);
  }
}
