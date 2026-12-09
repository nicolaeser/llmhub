import "server-only";
import { after } from "next/server";
import db from "@/lib/db/prisma";
import { fireAlert } from "@/lib/alerts/notify";
import { writeAudit } from "@/lib/audit";
import { AuthError } from "@/lib/auth/errors";
import { listProviders, providerIssuers, providerReady } from "@/lib/auth/identity-providers";
import { effectivePermissions, hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { securityEvent, userActor } from "@/lib/auth/security-events";
import { env } from "@/lib/env";
import { logger } from "@/lib/logging/logger";
import { renderMailHtml } from "@/lib/mail/html";
import { mailErrorCode, sendMail } from "@/lib/mail/send";
import type { CompanySignInRule, LocalSignInPolicy, LocalSignInRule } from "@/types/auth";
import type { ProviderSettings } from "@/types/identity-providers";
import type { SessionFactor } from "@/types/security";

export const EMERGENCY_ACCESS_LIMIT = 3;

type LocalAccount = {
  id: string;
  isOwner: boolean;
  emergencyAccess: boolean;
  externalId: string | null;
  orgId?: string | null;
};
type PolicyAccount = Pick<LocalAccount, "isOwner" | "emergencyAccess" | "orgId">;
type SignedInAccount = { id: string; username: string; email: string };

function ruleOf(providers: readonly ProviderSettings[]): LocalSignInRule {
  return {
    ssoOnly: providers.some((provider) => provider.sso_only),
    rolesFromProvider: providers.some((provider) => provider.app_roles),
    issuers: providers.flatMap(providerIssuers),
  };
}

export function localSignInPolicyOf(providers: readonly ProviderSettings[]): LocalSignInPolicy {
  const ready = providers.filter(providerReady);
  const byCompany = new Map<string, ProviderSettings[]>();
  for (const provider of ready) {
    if (provider.orgId) byCompany.set(provider.orgId, [...(byCompany.get(provider.orgId) ?? []), provider]);
  }
  const companies: CompanySignInRule[] = [...byCompany.entries()].map(([orgId, list]) => ({ orgId, ...ruleOf(list) }));
  return { ...ruleOf(ready.filter((provider) => provider.orgId === null)), companies };
}

export async function currentLocalSignInPolicy(providers?: readonly ProviderSettings[]): Promise<LocalSignInPolicy> {
  return localSignInPolicyOf(providers ?? (await listProviders()));
}

export function localSignInRule(policy: LocalSignInPolicy, orgId: string | null | undefined): LocalSignInRule {
  const companies = orgId ? policy.companies.filter((company) => company.orgId === orgId) : [];
  return {
    ssoOnly: policy.ssoOnly || companies.some((company) => company.ssoOnly),
    rolesFromProvider: policy.rolesFromProvider || companies.some((company) => company.rolesFromProvider),
    issuers: [...policy.issuers, ...companies.flatMap((company) => company.issuers)],
  };
}

export function localSignInRestricted(policy: LocalSignInPolicy, orgId?: string | null): boolean {
  const rule = localSignInRule(policy, orgId);
  return rule.ssoOnly || rule.rolesFromProvider;
}

export function localSignInAllowed(account: PolicyAccount, linked: boolean, policy: LocalSignInPolicy): boolean {
  if (account.isOwner || account.emergencyAccess) return true;
  const rule = localSignInRule(policy, account.orgId);
  if (rule.ssoOnly) return false;
  return !(rule.rolesFromProvider && linked);
}

export function hasEmergencyAccess(account: PolicyAccount, linked: boolean, policy: LocalSignInPolicy): boolean {
  return localSignInRestricted(policy, account.orgId) && localSignInAllowed(account, linked, policy);
}

function allIssuers(policy: LocalSignInPolicy): string[] {
  return [...new Set([...policy.issuers, ...policy.companies.flatMap((company) => company.issuers)])];
}

async function accountOrgId(account: LocalAccount, policy: LocalSignInPolicy): Promise<string | null> {
  if (account.orgId !== undefined) return account.orgId;
  if (!policy.companies.length) return null;
  const row = await db.orm.public.User.where({ id: account.id }).select("orgId").first();
  return row?.orgId ?? null;
}

export async function providerLinkedUserIds(policy: LocalSignInPolicy, userIds?: readonly string[]): Promise<Set<string>> {
  if (userIds && !userIds.length) return new Set();
  const issuers = allIssuers(policy);
  const issued = db.orm.public.UserIdentity.where((identity) => identity.issuer.in(issuers));
  const external = db.orm.public.User.where((user) => user.externalId.isNotNull());
  const [identities, provisioned] = await Promise.all([
    issuers.length
      ? (userIds ? issued.where((identity) => identity.userId.in([...userIds])) : issued).select("userId").all()
      : [],
    (userIds ? external.where((user) => user.id.in([...userIds])) : external).select("id").all(),
  ]);
  return new Set([...identities.map((row) => row.userId), ...provisioned.map((row) => row.id)]);
}

export async function localSignInAccess(account: LocalAccount): Promise<boolean> {
  const policy = await currentLocalSignInPolicy();
  const orgId = await accountOrgId(account, policy);
  if (!localSignInRestricted(policy, orgId)) return false;
  const linked = (await providerLinkedUserIds(policy, [account.id])).has(account.id);
  if (!localSignInAllowed({ ...account, orgId }, linked, policy)) throw new AuthError("SSO_REQUIRED");
  return true;
}

export async function localSessionRefused(account: LocalAccount & { identities: { issuer: string }[] }): Promise<boolean> {
  if (account.isOwner || account.emergencyAccess || (!account.externalId && !account.identities.length)) return false;
  const policy = await currentLocalSignInPolicy();
  const orgId = await accountOrgId(account, policy);
  const issuers = localSignInRule(policy, orgId).issuers;
  const linked = Boolean(account.externalId) || account.identities.some((identity) => issuers.includes(identity.issuer));
  return !localSignInAllowed({ ...account, orgId }, linked, policy);
}

async function adminRecipients(excludeUserId: string): Promise<string[]> {
  const users = await db.orm.public.User.where({ blocked: false })
    .where((user) => user.id.neq(excludeUserId))
    .select("email", "isOwner", "orgId")
    .include("role", (role) => role.select("permissions"))
    .all();
  return users
    .filter((user) =>
      hasPerm(
        effectivePermissions({ isOwner: user.isOwner, rolePermissions: user.role?.permissions ?? [], orgId: user.orgId }),
        PERMISSIONS.USERS_MANAGE,
      ),
    )
    .map((user) => user.email);
}

async function notifyEmergencySignIn(account: SignedInAccount, ipAddress: string | null): Promise<void> {
  const who = `${account.username} (${account.email})`;
  await fireAlert("emergency_sign_in", `${who} signed in locally with emergency access instead of the identity provider`, {
    type: "emergency_sign_in",
    params: { username: account.username },
    target: { kind: "console-user", id: account.id },
    audience: {
      kind: "permission",
      permission: PERMISSIONS.USERS_MANAGE,
      orgId: null,
      platformOnly: true,
      exclude: [account.id],
    },
    dedupeKey: `emergency_sign_in:${account.id}:${Date.now()}`,
  });
  const recipients = await adminRecipients(account.id);
  if (!recipients.length) return;
  const usersUrl = new URL("/users", env.NEXT_PUBLIC_APP_URL).toString();
  try {
    const result = await sendMail({
      to: recipients,
      subject: "Emergency sign-in to LLM Hub",
      text: [
        `${who} signed in with a local password or passkey instead of the identity provider.`,
        `IP address: ${ipAddress ?? "unknown"}`,
        "",
        "If you did not expect this, block the account on the users page:",
        usersUrl,
      ].join("\n"),
      html: renderMailHtml({
        lang: "en",
        brand: "LLM Hub",
        title: "Emergency sign-in",
        intro: `${who} signed in with a local password or passkey instead of the identity provider.`,
        rows: [{ label: "IP address", value: ipAddress ?? "unknown" }],
        paragraphs: ["If you did not expect this, block the account on the users page."],
        action: { label: "Open users", href: usersUrl },
        footer: "You receive this because you can manage users in LLM Hub.",
      }),
    });
    if (!result.sent) logger.info("auth.emergency_sign_in.mail_skipped", { userId: account.id });
  } catch (err) {
    logger.warn("auth.emergency_sign_in.mail_failed", { userId: account.id, error: mailErrorCode(err) });
  }
}

export async function recordEmergencySignIn(
  account: SignedInAccount,
  method: SessionFactor,
  ipAddress: string | null,
): Promise<void> {
  await db.orm.public.UserSecurityEvent.create({
    userId: account.id,
    ...securityEvent(userActor(account.id), "emergency_access.sign_in", ipAddress),
  });
  await writeAudit({
    actor: account.id,
    action: "user.emergency_sign_in",
    objectType: "user",
    objectId: account.id,
    after: { method },
  });
  logger.warn("auth.emergency_sign_in", { userId: account.id, method });
  after(() => notifyEmergencySignIn(account, ipAddress));
}
