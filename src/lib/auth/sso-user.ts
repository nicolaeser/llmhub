import "server-only";
import { randomBytes } from "node:crypto";
import db from "@/lib/db/prisma";
import { isUniqueViolation } from "@/lib/db/errors";
import { suspendCredentials } from "@/lib/auth/credentials";
import { sessionUserId } from "@/lib/auth/session";
import { hashPassword } from "@/lib/auth/password";
import { emailDomainAllowed } from "@/lib/auth/oidc-presets";
import {
  applyDirectoryRole,
  directoryOrgId,
  directoryRoleId,
  scimGroupValues,
} from "@/lib/auth/directory-roles";
import { securityEvent } from "@/lib/auth/security-events";
import { refuseIfNoOperators } from "@/lib/bootstrap/operators";
import { logger } from "@/lib/logging/logger";
import type { OidcIdentity, SsoFailure } from "@/types/auth";
import type { ProviderSettings } from "@/types/identity-providers";

const USER_FIELDS = ["id", "email", "blocked", "isOwner", "roleId", "orgId"] as const;

type SsoAccount = {
  id: string;
  email: string;
  blocked: boolean;
  isOwner: boolean;
  roleId: string | null;
  orgId: string | null;
};

export class SsoError extends Error {
  constructor(readonly reason: SsoFailure) {
    super(`SSO_${reason.toUpperCase()}`);
    this.name = "SsoError";
  }
}

export async function uniqueUsername(base: string): Promise<string> {
  const cleaned = base
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const seed = cleaned || "user";
  for (let n = 0; n < 50; n++) {
    const candidate = n === 0 ? seed : `${seed.slice(0, 36)}-${n}`;
    const exists = await db.orm.public.User.where({ username: candidate }).select("id").first();
    if (!exists) return candidate;
  }
  return `${seed.slice(0, 24)}-${randomBytes(4).toString("hex")}`;
}

export async function unusablePassword(): Promise<string> {
  return hashPassword(randomBytes(24).toString("base64url"));
}

async function matchUser(identity: OidcIdentity): Promise<{ user: SsoAccount | null; identityId: string | null }> {
  const linked = await db.orm.public.UserIdentity.where({ issuer: identity.issuer, subject: identity.subject })
    .select("id")
    .include("user", (user) => user.select(...USER_FIELDS))
    .first();
  if (linked?.user) return { user: linked.user, identityId: linked.id };
  const provisioned = identity.externalIds.length
    ? await db.orm.public.User.where((user) => user.externalId.in(identity.externalIds))
        .select(...USER_FIELDS)
        .first()
    : null;
  if (provisioned) return { user: provisioned, identityId: null };
  const byEmail = identity.email
    ? await db.orm.public.User.where({ email: identity.email }).select(...USER_FIELDS).first()
    : null;
  return { user: byEmail, identityId: null };
}

async function createSsoUser(email: string, provider: ProviderSettings, roleId: string | null): Promise<SsoAccount> {
  await refuseIfNoOperators();
  return db.orm.public.User.select(...USER_FIELDS).create({
    username: await uniqueUsername(email.split("@")[0] ?? "user"),
    email,
    password: await unusablePassword(),
    roleId,
    orgId: provider.orgId ?? (await directoryOrgId(provider)),
  });
}

async function refuseOtherCompany(user: SsoAccount, provider: ProviderSettings, ipAddress: string | null): Promise<never> {
  await db.orm.public.UserSecurityEvent.create({ userId: user.id, ...securityEvent("sso", "sso.refused", ipAddress) });
  logger.warn("sso.company_refused", { providerId: provider.id, userId: user.id });
  throw new SsoError("company");
}

async function refuseWithoutRole(userId: string | null, ipAddress: string | null): Promise<never> {
  if (userId) {
    const count = await db.orm.public.Session.where({ userId }).deleteAndCount();
    if (count) {
      await db.orm.public.UserSecurityEvent.create({ userId, ...securityEvent("sso", "sessions.revoked", ipAddress) });
    }
    await suspendCredentials(userId, "sso", ipAddress);
  }
  throw new SsoError("no_role");
}

async function linkSsoUser(identity: OidcIdentity, provider: ProviderSettings, ipAddress: string | null) {
  const match = await matchUser(identity);
  if (match.user?.isOwner) throw new SsoError("owner");
  if (match.user && provider.orgId !== null && match.user.orgId !== provider.orgId) {
    await refuseOtherCompany(match.user, provider, ipAddress);
  }
  const email = match.user?.email ?? identity.email;
  if (!email) throw new SsoError("email");
  if (!emailDomainAllowed(email, provider.allowed_domains)) throw new SsoError("domain");
  const appRoles = provider.app_roles ? (identity.appRoles ?? []) : null;
  const claimed = [...identity.groups, ...(appRoles ?? [])];
  const source = { id: provider.id, orgId: provider.orgId };
  const values = match.user ? [...claimed, ...(await scimGroupValues(match.user.id, source))] : claimed;
  const roleId = await directoryRoleId(provider, values, appRoles);
  if (appRoles && !roleId) await refuseWithoutRole(match.user?.id ?? null, ipAddress);
  const user = match.user ?? (await createSsoUser(email, provider, roleId));
  const managed = appRoles !== null;
  if (match.identityId) {
    await db.orm.public.UserIdentity.where({ id: match.identityId }).update({
      appRoles: managed,
      lastLoginAt: new Date(),
      providerId: provider.id,
    });
  } else {
    const other = await db.orm.public.UserIdentity.where({ userId: user.id, issuer: identity.issuer }).select("id").first();
    if (other) throw new SsoError("conflict");
    await db.orm.public.UserIdentity.create({
      userId: user.id,
      issuer: identity.issuer,
      subject: identity.subject,
      appRoles: managed,
      lastLoginAt: new Date(),
      providerId: provider.id,
    });
  }
  if (provider.role_mappings.length || managed) await applyDirectoryRole(user, roleId, "sso", ipAddress);
  return { id: user.id, blocked: user.blocked };
}

export async function sessionHeldBy(sessionCookie: string | undefined, identity: OidcIdentity): Promise<boolean> {
  const userId = await sessionUserId(sessionCookie);
  if (!userId) return false;
  const link = await db.orm.public.UserIdentity.where({ issuer: identity.issuer, subject: identity.subject })
    .select("userId")
    .first();
  return link?.userId === userId;
}

export async function signInWithSso(
  identity: OidcIdentity,
  provider: ProviderSettings,
  ipAddress: string | null,
): Promise<{ id: string; blocked: boolean }> {
  try {
    return await linkSsoUser(identity, provider, ipAddress);
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    return linkSsoUser(identity, provider, ipAddress);
  }
}
