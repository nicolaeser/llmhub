import "server-only";
import { mobileAppPolicy, mobileAppSettings } from "@/lib/settings/mobile-app";
import db from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { consoleScopeOf, sessionAccessKey } from "@/lib/auth/console-scope";
import { requireAppSession } from "@/lib/auth/guards";
import { providerForStoredLink, providerSettings, readyProviders } from "@/lib/auth/identity-providers";
import { providerName } from "@/lib/auth/oidc-presets";
import { companyOf } from "@/lib/auth/scope";
import { recordSecurityEvent, userActor } from "@/lib/auth/security-events";
import { requestMeta, SESSION_FACTORS, ssoRecheckDueAt } from "@/lib/auth/session";
import { APP_PLATFORMS, APP_SESSION_IDLE_TTL_MS } from "@/lib/auth/session-kind";
import { setAppWorkspace } from "@/lib/auth/workspace";
import { openSections } from "@/lib/console/nav-access";
import type { AppSessionGrant, AppSessionPayload } from "@/types/app-api";
import type { AppDevice } from "@/types/auth";
import type { ConsoleScopeState } from "@/types/console";
import type { IssuedSession, SessionFactor, SessionFields } from "@/types/security";

const IDLE_TIMEOUT_SECONDS = APP_SESSION_IDLE_TTL_MS / 1000;

export function appSessionFields(device: AppDevice): SessionFields {
  return {
    kind: "app",
    deviceName: device.name,
    platform: device.platform,
    appVersion: device.appVersion,
    installationId: device.installationId,
  };
}

export async function finishAppSession(
  issue: IssuedSession,
  factor: SessionFactor,
  device: AppDevice,
): Promise<AppSessionGrant> {
  const row = await db.orm.public.Session.where({ tokenHash: issue.tokenHash })
    .select("id", "userId", "createdAt", "expiresAt", "ipAddress")
    .first();
  if (!row) throw new Error("Unauthorized");
  const replaced = await db.orm.public.Session.where({ userId: row.userId, kind: "app", installationId: device.installationId })
    .where((session) => session.id.neq(row.id))
    .deleteAndCount();
  const actor = userActor(row.userId);
  if (replaced) await recordSecurityEvent(row.userId, actor, "app_session.revoked", row.ipAddress);
  await recordSecurityEvent(row.userId, actor, "app_session.created", row.ipAddress);
  await writeAudit({
    actor: row.userId,
    action: "app_session.create",
    objectType: "session",
    objectId: row.id,
    after: {
      deviceName: device.name,
      platform: device.platform,
      appVersion: device.appVersion,
      factor,
      replaced,
    },
  });
  return {
    token: issue.token,
    id: row.id,
    factor,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS,
  };
}

export async function loadAppSession(): Promise<AppSessionPayload> {
  const principal = await requireAppSession();
  const row = await db.orm.public.Session.where({ id: principal.sessionId })
    .select("createdAt", "expiresAt", "deviceName", "platform")
    .include("sso", (sso) =>
      sso
        .select("refreshToken", "validatedAt", "providerId", "issuer")
        .include("provider", (provider) => provider),
    )
    .first();
  if (!row) throw new Error("Unauthorized");
  const factor = SESSION_FACTORS.find((value) => value === principal.secondFactor);
  if (!factor) throw new Error("Unauthorized");
  const company = companyOf(principal);
  const recheckDueAt = factor === "SSO" ? ssoRecheckDueAt(row.sso, row.createdAt) : null;
  const resolvedSso =
    factor !== "SSO" || !row.sso
      ? null
      : row.sso.provider
        ? providerSettings(row.sso.provider)
        : await providerForStoredLink(row.sso, await readyProviders());
  const ssoProvider = resolvedSso ? { slug: resolvedSso.slug, name: providerName(resolvedSso) } : null;
  return {
    user: {
      id: principal.user.id,
      username: principal.user.username,
      email: principal.user.email,
      isOwner: principal.isOwner,
      orgId: principal.user.orgId,
      mustChangePassword: false,
    },
    role: principal.role,
    permissions: principal.permissions,
    companyScoped: Boolean(company),
    workspaceOrgId: principal.workspaceOrgId ?? null,
    session: {
      id: principal.sessionId,
      factor,
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS,
      deviceName: row.deviceName,
      platform: APP_PLATFORMS.find((value) => value === row.platform) ?? null,
    },
    sso: factor === "SSO" ? { recheckDueAt: recheckDueAt?.toISOString() ?? null, provider: ssoProvider } : null,
    nav: openSections(principal.permissions, company ? "company" : "platform"),
    scope: await consoleScopeOf(principal),
    accessKey: sessionAccessKey(principal),
    policy: mobileAppPolicy(await mobileAppSettings()),
  };
}

export async function changeAppWorkspace(raw: unknown): Promise<ConsoleScopeState> {
  const principal = await requireAppSession();
  const change = await setAppWorkspace(raw);
  return consoleScopeOf({ ...principal, workspaceOrgId: change.orgId });
}

export async function signOutAppSession(): Promise<void> {
  const principal = await requireAppSession();
  const count = await db.orm.public.Session.where({ id: principal.sessionId, kind: "app" }).deleteAndCount();
  if (!count) return;
  const userId = principal.user.id;
  await recordSecurityEvent(userId, userActor(userId), "app_session.revoked", (await requestMeta()).ipAddress);
  await writeAudit({
    actor: userId,
    action: "app_session.revoke",
    objectType: "session",
    objectId: principal.sessionId,
  });
}
