import "server-only";
import db from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { SSO_UNVERIFIED_LIMIT_MS } from "@/lib/auth/cookie";
import { suspendCredentials } from "@/lib/auth/credentials";
import { applyDirectoryRole, directoryRoleId, scimGroupValues, writeDirectoryRole } from "@/lib/auth/directory-roles";
import { oidcIsReady, refreshOidcGrant, resolveOidc, verifyLogoutToken } from "@/lib/auth/oidc";
import { securityEvent } from "@/lib/auth/security-events";
import { open, seal } from "@/lib/crypto";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { getEnterprise, normalizeOidc } from "@/lib/settings/enterprise";
import type { OidcGrant, OidcRefresh, OidcSettings, ResolvedOidc } from "@/types/auth";

export const SSO_REVALIDATE_INTERVAL_MS = 5 * 60_000;
const SSO_REVALIDATE_BATCH = 100;
const SSO_ACTOR = "sso";

type AccessUser = { id: string; isOwner: boolean; roleId: string | null };
type StoredGrant = { subject: string; refreshToken: string | null };

const ACCESS_FIELDS = ["id", "isOwner", "roleId"] as const;

export async function recordSsoSession(sessionId: string, grant: OidcGrant): Promise<void> {
  await db.orm.public.SsoSession.create({
    sessionId,
    issuer: grant.identity.issuer,
    subject: grant.identity.subject,
    sid: grant.sid || null,
    refreshToken: grant.refreshToken ? seal(grant.refreshToken) : null,
  });
}

async function sessionsRevoked(userId: string): Promise<void> {
  await db.orm.public.UserSecurityEvent.create({ userId, ...securityEvent(SSO_ACTOR, "sessions.revoked", null) });
}

export async function endProviderAccess(user: AccessUser, oidc: OidcSettings): Promise<number> {
  const ended = await db.orm.public.Session.where({ userId: user.id }).deleteAndCount();
  if (ended) await sessionsRevoked(user.id);
  await suspendCredentials(user.id, SSO_ACTOR, null);
  if (!oidc.app_roles || user.isOwner || !user.roleId) return ended;
  await db.transaction((tx) => writeDirectoryRole(tx, user.id, null, SSO_ACTOR, null));
  await writeAudit({
    actor: SSO_ACTOR,
    action: "user.role_synced",
    objectType: "user",
    objectId: user.id,
    before: { roleId: user.roleId },
    after: { roleId: null },
  });
  return ended;
}

export async function backchannelLogout(logoutToken: string, fetchFn: typeof fetch = fetch): Promise<number> {
  const oidc = normalizeOidc((await getEnterprise()).oidc);
  if (!oidcIsReady(oidc)) throw new Error("oidc not configured");
  const resolved = resolveOidc(oidc);
  const logout = await verifyLogoutToken(resolved, logoutToken, fetchFn);
  const found = await db.orm.public.SsoSession.where({
    issuer: logout.issuer,
    ...(logout.subject ? { subject: logout.subject } : {}),
    ...(logout.sid ? { sid: logout.sid } : {}),
  })
    .select("sessionId", "subject", "refreshToken")
    .include("session", (session) => session.select("id").include("user", (owner) => owner.select(...ACCESS_FIELDS)))
    .all();
  const rows = found.flatMap((row) => (row.session?.user ? [{ ...row, user: row.session.user }] : []));
  if (!rows.length) return 0;
  const count = await db.orm.public.Session.where((session) => session.id.in(rows.map((row) => row.sessionId))).deleteAndCount();
  const users = new Map(rows.map((row) => [row.user.id, row.user]));
  for (const userId of users.keys()) await sessionsRevoked(userId);
  for (const user of users.values()) {
    const grant = rows.find((row) => row.user.id === user.id && row.refreshToken);
    if (grant && (await accessRemoved(oidc, resolved, user, grant, fetchFn))) await endProviderAccess(user, oidc);
  }
  return count;
}

async function accessRemoved(
  oidc: OidcSettings,
  resolved: ResolvedOidc,
  user: AccessUser,
  grant: StoredGrant,
  fetchFn: typeof fetch,
): Promise<boolean> {
  try {
    const refreshed = await refreshOidcGrant({
      resolved,
      refreshToken: open(grant.refreshToken ?? ""),
      subject: grant.subject,
      fetchFn,
    });
    return refreshed.status === "refused" || (await refreshedRoleId(oidc, user.id, refreshed)) === null;
  } catch (err) {
    logger.warn("sso.logout_check_failed", errorFields(err));
    return false;
  }
}

async function refreshedRoleId(oidc: OidcSettings, userId: string, refreshed: OidcRefresh): Promise<string | null | undefined> {
  if (refreshed.status !== "valid" || !oidc.app_roles || !refreshed.groups) return undefined;
  const appRoles = refreshed.appRoles ?? [];
  const values = [...refreshed.groups, ...appRoles, ...(await scimGroupValues(userId))];
  return directoryRoleId(oidc, values, appRoles);
}

async function endUnverifiedSession(sessionId: string, userId: string): Promise<number> {
  const count = await db.orm.public.Session.where({ id: sessionId }).deleteAndCount();
  if (!count) return 0;
  await db.orm.public.UserSecurityEvent.create({ userId, ...securityEvent(SSO_ACTOR, "sessions.unverified", null) });
  await writeAudit({ actor: SSO_ACTOR, action: "user.session_unverified", objectType: "user", objectId: userId });
  return count;
}

async function applyRefreshedRole(oidc: OidcSettings, user: AccessUser, refreshed: OidcRefresh): Promise<number> {
  const roleId = await refreshedRoleId(oidc, user.id, refreshed);
  if (roleId === undefined) return 0;
  if (!roleId) return endProviderAccess(user, oidc);
  user.roleId = await applyDirectoryRole(user, roleId, SSO_ACTOR, null);
  return 0;
}

export async function revalidateSsoSessions(now = new Date(), fetchFn: typeof fetch = fetch): Promise<number> {
  const oidc = normalizeOidc((await getEnterprise()).oidc);
  if (!oidcIsReady(oidc)) return 0;
  const found = await db.orm.public.SsoSession.where((row) => row.refreshToken.isNotNull())
    .where((row) => row.checkedAt.lt(new Date(now.getTime() - SSO_REVALIDATE_INTERVAL_MS)))
    .where((row) => row.session.some((session) => session.expiresAt.gt(now)))
    .select("id", "sessionId", "subject", "refreshToken", "validatedAt")
    .include("session", (session) => session.select("id").include("user", (owner) => owner.select(...ACCESS_FIELDS)))
    .orderBy((row) => row.checkedAt.asc())
    .limit(SSO_REVALIDATE_BATCH)
    .all();
  const due = found.flatMap((row) => (row.session?.user ? [{ ...row, user: row.session.user }] : []));
  const resolved = resolveOidc(oidc);
  const users = new Map<string, AccessUser>();
  const gone = new Set<string>();
  let ended = 0;
  for (const row of due) {
    if (gone.has(row.user.id)) continue;
    const user = users.get(row.user.id) ?? { ...row.user };
    users.set(user.id, user);
    try {
      const refreshed = await refreshOidcGrant({
        resolved,
        refreshToken: open(row.refreshToken ?? ""),
        subject: row.subject,
        fetchFn,
      });
      if (refreshed.status === "refused") {
        ended += await endProviderAccess(user, oidc);
        gone.add(user.id);
        continue;
      }
      const stored = await db.orm.public.SsoSession.where({ id: row.id }).update({
        refreshToken: seal(refreshed.refreshToken),
        checkedAt: now,
        validatedAt: now,
      });
      if (!stored) throw new Error("sso session gone");
      const revoked = await applyRefreshedRole(oidc, user, refreshed);
      if (revoked) gone.add(user.id);
      ended += revoked;
    } catch (err) {
      logger.warn("sso.revalidate_failed", errorFields(err));
      if (now.getTime() - row.validatedAt.getTime() >= SSO_UNVERIFIED_LIMIT_MS) {
        ended += await endUnverifiedSession(row.sessionId, user.id);
        continue;
      }
      await db.orm.public.SsoSession.where({ id: row.id }).updateAndCount({ checkedAt: now });
    }
  }
  return ended;
}
