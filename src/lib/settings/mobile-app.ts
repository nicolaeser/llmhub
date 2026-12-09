import "server-only";
import db from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { ApiProblem } from "@/lib/http/problem";
import { getEnterprise, normalizeMobileApp, patchEnterprise } from "@/lib/settings/enterprise";
import { mobileAppSettingsSchema } from "@/schemas/app/settings";
import type {
  MobileAppPolicy,
  MobileAppSettings,
  MobileAppSettingsInput,
  MobileAppSettingsView,
} from "@/types/app-api";

export async function mobileAppSettings(): Promise<MobileAppSettings> {
  return normalizeMobileApp((await getEnterprise()).mobile_app);
}

export async function appAccessEnabled(): Promise<boolean> {
  return (await mobileAppSettings()).enabled;
}

export function roleAllowed(settings: MobileAppSettings, user: { isOwner: boolean; roleId: string | null }): boolean {
  if (user.isOwner || settings.allowed_role_ids === null) return true;
  return Boolean(user.roleId && settings.allowed_role_ids.includes(user.roleId));
}

export async function assertAppAllowed(userId: string): Promise<void> {
  const [settings, user] = await Promise.all([
    mobileAppSettings(),
    db.orm.public.User.where({ id: userId }).select("isOwner", "roleId").first(),
  ]);
  if (!settings.enabled) throw new ApiProblem("APP_ACCESS_DISABLED");
  if (!user || !roleAllowed(settings, user)) throw new ApiProblem("APP_NOT_ALLOWED");
}

export function mobileAppPolicy(settings: MobileAppSettings): MobileAppPolicy {
  return {
    requireAppLock: settings.require_app_lock,
    lockAfterSeconds: settings.lock_after_seconds,
    pushDetail: settings.push_detail,
  };
}

async function settingsView(settings: MobileAppSettings, canManage: boolean): Promise<MobileAppSettingsView> {
  const [roles, appSessions] = await Promise.all([
    db.orm.public.Role.select("id", "name", "templateKey")
      .orderBy((role) => role.createdAt.asc())
      .all(),
    db.orm.public.Session.where({ kind: "app" })
      .where((session) => session.expiresAt.gt(new Date()))
      .aggregate((aggregate) => ({ sessions: aggregate.count() })),
  ]);
  return {
    enabled: settings.enabled,
    push: settings.push,
    backgroundVerification: settings.background_verification,
    expoAccessTokenSet: Boolean(settings.expo_access_token),
    allowedRoleIds: settings.allowed_role_ids,
    pushDetail: settings.push_detail,
    requireAppLock: settings.require_app_lock,
    lockAfterSeconds: settings.lock_after_seconds,
    roles,
    appSessions: appSessions.sessions,
    canManage,
  };
}

export async function loadMobileAppSettings(): Promise<MobileAppSettingsView> {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_READ);
  return settingsView(await mobileAppSettings(), hasPerm(session.permissions, PERMISSIONS.SETTINGS_MANAGE));
}

function auditState(settings: MobileAppSettings) {
  const { expo_access_token: token, ...rest } = settings;
  return { ...rest, expo_access_token_set: Boolean(token) };
}

export async function saveMobileAppSettings(raw: unknown): Promise<MobileAppSettingsView> {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_MANAGE);
  const input: MobileAppSettingsInput = mobileAppSettingsSchema.parse(raw);
  const roleIds = input.allowedRoleIds === null ? null : [...new Set(input.allowedRoleIds)];
  if (roleIds?.length) {
    const { known } = await db.orm.public.Role.where((role) => role.id.in(roleIds)).aggregate((aggregate) => ({
      known: aggregate.count(),
    }));
    if (known !== roleIds.length) throw new ApiProblem("VALIDATION", "an allowed role does not exist");
  }
  const before = await mobileAppSettings();
  const token = input.expoAccessToken === undefined ? before.expo_access_token : (input.expoAccessToken ?? "").trim();
  const next = normalizeMobileApp({
    enabled: input.enabled,
    push: input.push,
    background_verification: input.backgroundVerification,
    expo_access_token: token,
    allowed_role_ids: roleIds,
    push_detail: input.pushDetail,
    require_app_lock: input.requireAppLock,
    lock_after_seconds: input.lockAfterSeconds,
  });
  await patchEnterprise({ mobile_app: next });
  const ended =
    before.enabled && !next.enabled ? await db.orm.public.Session.where({ kind: "app" }).deleteAndCount() : 0;
  await writeAudit({
    actor: session.user.id,
    action: "settings.mobile_app",
    objectType: "enterprise",
    objectId: "mobile_app",
    before: auditState(before),
    after: {
      ...auditState(next),
      expo_access_token_changed: token !== before.expo_access_token,
      app_sessions_ended: ended,
    },
  });
  return settingsView(next, true);
}
