import "server-only";
import db from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { SSO_UNVERIFIED_LIMIT_MS, verifySessionCookie } from "@/lib/auth/cookie";
import { suspendCredentials } from "@/lib/auth/credentials";
import { applyDirectoryRole, directoryRoleId, scimGroupValues, writeDirectoryRole } from "@/lib/auth/directory-roles";
import {
  listProviders,
  providerForStoredLink,
  providerReady,
  readyProviders,
  resolveProvider,
  storedLinkResolver,
} from "@/lib/auth/identity-providers";
import {
  entraTenantIdIssuer,
  refreshOidcGrant,
  unverifiedIssuer,
  verifyLogoutToken,
} from "@/lib/auth/oidc";
import { securityEvent } from "@/lib/auth/security-events";
import { digest, open, seal } from "@/lib/crypto";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import type { OidcGrant, OidcRefresh } from "@/types/auth";
import type { ProviderSettings } from "@/types/identity-providers";

export const SSO_REVALIDATE_INTERVAL_MS = 5 * 60_000;
const SSO_REVALIDATE_BATCH = 100;
const SSO_ACTOR = "sso";

type AccessUser = { id: string; isOwner: boolean; roleId: string | null };
type StoredGrant = { subject: string; refreshToken: string | null };

export const SSO_REFUSAL_ENDS_SESSION = "end_session";
export const SSO_REFUSAL_ENDS_ACCESS = "end_access";

const ACCESS_FIELDS = ["id", "isOwner", "roleId"] as const;

export async function recordSsoSession(
  sessionId: string,
  grant: OidcGrant,
  providerId: string,
  refusal: string = SSO_REFUSAL_ENDS_ACCESS,
): Promise<void> {
  await db.orm.public.SsoSession.create({
    sessionId,
    issuer: grant.identity.issuer,
    subject: grant.identity.subject,
    sid: grant.sid || null,
    refreshToken: grant.refreshToken ? seal(grant.refreshToken) : null,
    providerId,
    refusal,
  });
}

export async function sessionProvider(sessionCookie: string | undefined): Promise<ProviderSettings | null> {
  const token = sessionCookie ? await verifySessionCookie(sessionCookie) : null;
  if (!token) return null;
  const row = await db.orm.public.Session.where({ tokenHash: digest(token) })
    .select("id")
    .include("sso", (sso) => sso.select("providerId", "issuer"))
    .first();
  return row?.sso ? providerForStoredLink(row.sso, await readyProviders()) : null;
}

async function sessionsRevoked(userId: string): Promise<void> {
  await db.orm.public.UserSecurityEvent.create({ userId, ...securityEvent(SSO_ACTOR, "sessions.revoked", null) });
}

export async function endProviderAccess(user: AccessUser, provider: Pick<ProviderSettings, "app_roles">): Promise<number> {
  const ended = await db.orm.public.Session.where({ userId: user.id }).deleteAndCount();
  if (ended) await sessionsRevoked(user.id);
  await suspendCredentials(user.id, SSO_ACTOR, null);
  if (!provider.app_roles || user.isOwner || !user.roleId) return ended;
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

function logoutCandidates(providers: readonly ProviderSettings[], issuer: string): ProviderSettings[] {
  if (!issuer) return [];
  return providers.filter((provider) => provider.issuer === issuer || entraTenantIdIssuer(provider.issuer, issuer));
}

async function verifiedLogout(token: string, fetchFn: typeof fetch) {
  const candidates = logoutCandidates(await readyProviders(), unverifiedIssuer(token));
  if (!candidates.length) throw new Error("oidc not configured");
  let failure: unknown = null;
  for (const provider of candidates) {
    try {
      return { provider, logout: await verifyLogoutToken(resolveProvider(provider), token, fetchFn) };
    } catch (err) {
      failure = err;
    }
  }
  throw failure;
}

export async function backchannelLogout(logoutToken: string, fetchFn: typeof fetch = fetch): Promise<number> {
  const { provider, logout } = await verifiedLogout(logoutToken, fetchFn);
  const found = await db.orm.public.SsoSession.where({
    issuer: logout.issuer,
    ...(logout.subject ? { subject: logout.subject } : {}),
    ...(logout.sid ? { sid: logout.sid } : {}),
  })
    .where((row, { fns }) =>
      provider.orgId === null ? fns.or(row.providerId.eq(provider.id), row.providerId.isNull()) : row.providerId.eq(provider.id),
    )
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
    if (grant && (await accessRemoved(provider, user, grant, fetchFn))) await endProviderAccess(user, provider);
  }
  return count;
}

async function accessRemoved(
  provider: ProviderSettings,
  user: AccessUser,
  grant: StoredGrant,
  fetchFn: typeof fetch,
): Promise<boolean> {
  try {
    const refreshed = await refreshOidcGrant({
      resolved: resolveProvider(provider),
      refreshToken: open(grant.refreshToken ?? ""),
      subject: grant.subject,
      fetchFn,
    });
    return refreshed.status === "refused" || (await refreshedRoleId(provider, user.id, refreshed)) === null;
  } catch (err) {
    logger.warn("sso.logout_check_failed", errorFields(err));
    return false;
  }
}

async function refreshedRoleId(
  provider: ProviderSettings,
  userId: string,
  refreshed: OidcRefresh,
): Promise<string | null | undefined> {
  if (refreshed.status !== "valid" || !provider.app_roles || !refreshed.groups) return undefined;
  const appRoles = refreshed.appRoles ?? [];
  const groups = await scimGroupValues(userId, { id: provider.id, orgId: provider.orgId });
  return directoryRoleId(provider, [...refreshed.groups, ...appRoles, ...groups], appRoles);
}

async function endUnverifiedSession(sessionId: string, userId: string): Promise<number> {
  const count = await db.orm.public.Session.where({ id: sessionId }).deleteAndCount();
  if (!count) return 0;
  await db.orm.public.UserSecurityEvent.create({ userId, ...securityEvent(SSO_ACTOR, "sessions.unverified", null) });
  await writeAudit({ actor: SSO_ACTOR, action: "user.session_unverified", objectType: "user", objectId: userId });
  return count;
}

async function applyRefreshedRole(provider: ProviderSettings, user: AccessUser, refreshed: OidcRefresh): Promise<number> {
  const roleId = await refreshedRoleId(provider, user.id, refreshed);
  if (roleId === undefined) return 0;
  if (!roleId) return endProviderAccess(user, provider);
  user.roleId = await applyDirectoryRole(user, roleId, SSO_ACTOR, null);
  return 0;
}

async function dueSessions(now: Date, readyIds: readonly string[]) {
  const found = await db.orm.public.SsoSession.where((row) => row.refreshToken.isNotNull())
    .where((row) => row.checkedAt.lt(new Date(now.getTime() - SSO_REVALIDATE_INTERVAL_MS)))
    .where((row) => row.session.some((session) => session.expiresAt.gt(now)))
    .where((row, { fns }) => fns.or(row.providerId.in([...readyIds]), row.providerId.isNull()))
    .select("id", "sessionId", "subject", "refreshToken", "refusal", "validatedAt", "providerId", "issuer")
    .include("session", (session) => session.select("id").include("user", (owner) => owner.select(...ACCESS_FIELDS)))
    .orderBy((row) => row.checkedAt.asc())
    .limit(SSO_REVALIDATE_BATCH)
    .all();
  return found.flatMap((row) => (row.session?.user ? [{ ...row, user: row.session.user }] : []));
}

export async function revalidateSsoSessions(now = new Date(), fetchFn: typeof fetch = fetch): Promise<number> {
  const providers = await listProviders();
  const ready = providers.filter(providerReady);
  if (!ready.length) return 0;
  const due = await dueSessions(
    now,
    ready.map((provider) => provider.id),
  );
  const resolve = await storedLinkResolver(ready);
  const users = new Map<string, AccessUser>();
  const gone = new Set<string>();
  let ended = 0;
  for (const row of due) {
    if (gone.has(row.user.id)) continue;
    const provider = resolve(row);
    if (!provider) {
      await db.orm.public.SsoSession.where({ id: row.id }).updateAndCount({ checkedAt: now });
      continue;
    }
    const user = users.get(row.user.id) ?? { ...row.user };
    users.set(user.id, user);
    try {
      const refreshed = await refreshOidcGrant({
        resolved: resolveProvider(provider),
        refreshToken: open(row.refreshToken ?? ""),
        subject: row.subject,
        fetchFn,
      });
      if (refreshed.status === "refused") {
        if (row.refusal === SSO_REFUSAL_ENDS_SESSION) {
          ended += await endUnverifiedSession(row.sessionId, user.id);
          continue;
        }
        ended += await endProviderAccess(user, provider);
        gone.add(user.id);
        continue;
      }
      const stored = await db.orm.public.SsoSession.where({ id: row.id }).update({
        refreshToken: seal(refreshed.refreshToken),
        checkedAt: now,
        validatedAt: now,
      });
      if (!stored) throw new Error("sso session gone");
      const revoked = await applyRefreshedRole(provider, user, refreshed);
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
