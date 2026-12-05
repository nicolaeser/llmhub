import "server-only";
import { and } from "@prisma/orm-postgres/orm-client";
import { SSO_UNVERIFIED_LIMIT_MS } from "@/lib/auth/cookie";
import { mobileAppSettings } from "@/lib/settings/mobile-app";
import { loadDetectionState, storeDetectionState } from "@/lib/notifications/detection";
import { buildPushMessage, pushDevices, sendMessages, type PushMessage } from "@/lib/notifications/push";

export async function pushRecheckReminders(now = new Date()): Promise<number> {
  const policy = await mobileAppSettings();
  if (!policy.enabled || !policy.push) return 0;
  const unverifiedSince = new Date(now.getTime() - SSO_UNVERIFIED_LIMIT_MS);
  const devices = await pushDevices()
    .where((device) =>
      device.session.some((session) =>
        and(
          session.kind.eq("app"),
          session.secondFactor.eq("SSO"),
          session.expiresAt.gt(now),
          session.user.some((user) => user.blocked.eq(false)),
          session.sso.some((sso) => and(sso.refreshToken.isNull(), sso.validatedAt.lte(unverifiedSince))),
        ),
      ),
    )
    .all();
  const { state: previous } = await loadDetectionState("notify_push");
  const next: Record<string, string> = {};
  const batch: { message: PushMessage; deviceId: string; notificationId: string | null }[] = [];
  for (const device of devices) {
    if (!device.session) continue;
    const validated = device.session.sso?.validatedAt.toISOString() ?? "";
    const key = `recheck:${device.sessionId}`;
    next[key] = validated;
    if (previous[key] === validated) continue;
    const message = await buildPushMessage(
      {
        id: "",
        userId: device.userId,
        category: "security",
        type: "session_recheck_required",
        severity: "warning",
        params: {},
        subjectType: "account-security",
        subjectId: "",
        subjectParams: {},
        orgId: null,
        permission: null,
        createdAt: now,
        readAt: null,
      },
      { ...device, platform: device.session.platform },
      policy,
    );
    if (message) batch.push({ message, deviceId: device.id, notificationId: null });
  }
  const sent = batch.length ? await sendMessages(batch, policy) : 0;
  await storeDetectionState("notify_push", previous, next);
  return sent;
}
