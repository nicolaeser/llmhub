import "server-only";
import db from "@/lib/db/prisma";
import { PERMISSIONS } from "@/lib/auth/permissions";
import {
  afterCursor,
  clampText,
  formatCursor,
  loadDetectionState,
  parseCursor,
  storeDetectionState,
  type Cursor,
} from "@/lib/notifications/detection";
import { publishNotifications } from "@/lib/notifications/publish";
import type { NotificationDraft } from "@/types/notifications";

const BATCH = 500;

export const SECURITY_EVENT_TYPES: Record<string, string> = {
  "password.changed": "password_changed",
  "password.reset": "password_changed",
  "2fa.enrolled": "two_factor_changed",
  "2fa.replaced": "two_factor_changed",
  "2fa.reset": "two_factor_changed",
  "2fa.recovery_regenerated": "two_factor_changed",
  "2fa.recovery_used": "recovery_code_used",
  "passkey.added": "passkey_added",
  "passkey.removed": "passkey_removed",
  "management_key.created": "management_key_created",
  "management_key.revoked": "management_key_revoked",
  "sessions.revoked": "sessions_revoked",
  "credentials.suspended": "credentials_suspended",
  "credentials.restored": "credentials_restored",
  "role.changed": "role_changed",
};

export const SIGN_IN_SETTINGS_ACTIONS = ["settings.sign_in", "settings.app_roles_mode"];

const ACCOUNT_TARGET = { kind: "account-security" as const, id: "" };

const last = <T extends { createdAt: Date; id: string }>(rows: T[], fallback: Cursor): Cursor =>
  rows.length ? { at: rows[rows.length - 1].createdAt, id: rows[rows.length - 1].id } : fallback;

export async function notifySecurityActivity(now = new Date()): Promise<number> {
  const { state: previous, first } = await loadDetectionState("notify_security");
  const start: Cursor = { at: now, id: "" };
  if (first) {
    const cursor = formatCursor(start);
    await storeDetectionState("notify_security", previous, { events: cursor, sessions: cursor, audit: cursor });
    return 0;
  }
  const eventsFrom = parseCursor(previous.events) ?? start;
  const sessionsFrom = parseCursor(previous.sessions) ?? start;
  const auditFrom = parseCursor(previous.audit) ?? start;
  const [events, sessions, audits] = await Promise.all([
    db.orm.public.UserSecurityEvent.where(afterCursor(eventsFrom))
      .orderBy([(row) => row.createdAt.asc(), (row) => row.id.asc()])
      .limit(BATCH)
      .select("id", "userId", "action", "createdAt")
      .all(),
    db.orm.public.Session.where(afterCursor(sessionsFrom))
      .orderBy([(row) => row.createdAt.asc(), (row) => row.id.asc()])
      .limit(BATCH)
      .select("id", "userId", "kind", "secondFactor", "deviceName", "platform", "createdAt")
      .all(),
    db.orm.public.GatewayAuditLog.where(afterCursor(auditFrom))
      .where((row) => row.action.in([...SIGN_IN_SETTINGS_ACTIONS]))
      .orderBy([(row) => row.createdAt.asc(), (row) => row.id.asc()])
      .limit(BATCH)
      .select("id", "createdAt")
      .all(),
  ]);
  const drafts: NotificationDraft[] = [];
  for (const event of events) {
    const type = SECURITY_EVENT_TYPES[event.action];
    if (!type) continue;
    drafts.push({
      type,
      params: {},
      target: ACCOUNT_TARGET,
      audience: { kind: "self", userId: event.userId },
      dedupeKey: `security:${event.id}`,
    });
  }
  for (const session of sessions) {
    const app = session.kind === "app";
    drafts.push({
      type: app ? "app_device_added" : "sign_in_new",
      params: app
        ? { deviceName: clampText(session.deviceName, 40), platform: session.platform ?? "other" }
        : { kind: "web", factor: session.secondFactor },
      target: ACCOUNT_TARGET,
      audience: { kind: "self", userId: session.userId },
      dedupeKey: `session:${session.id}`,
    });
  }
  for (const audit of audits) {
    drafts.push({
      type: "sign_in_settings_changed",
      params: {},
      target: { kind: "settings", id: "sign-in" },
      audience: { kind: "permission", permission: PERMISSIONS.SETTINGS_READ, orgId: null, platformOnly: true },
      dedupeKey: `sign_in_settings_changed:${audit.id}`,
    });
  }
  const written = drafts.length ? await publishNotifications(drafts) : 0;
  await storeDetectionState("notify_security", previous, {
    events: formatCursor(last(events, eventsFrom)),
    sessions: formatCursor(last(sessions, sessionsFrom)),
    audit: formatCursor(last(audits, auditFrom)),
  });
  return written;
}
