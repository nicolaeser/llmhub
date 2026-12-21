import "server-only";
import db from "@/lib/db/prisma";
import { env } from "@/lib/env";
import { jobsEnabled } from "@/lib/jobs/connection";
import { enqueuePush } from "@/lib/jobs/queues";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { APP_SESSION_IDLE_TTL_MS } from "@/lib/auth/session-kind";
import { ssoRecheckDueAt } from "@/lib/auth/session";
import { mobileAppSettings } from "@/lib/settings/mobile-app";
import { notificationReaders, inReaderScope } from "@/lib/notifications/audience";
import { notificationSpec, timeSensitive } from "@/lib/notifications/catalog";
import { notificationItem } from "@/lib/notifications/feed";
import { settingsOfRow } from "@/lib/notifications/preferences";
import { notificationText, type NotificationLocale } from "@/lib/notifications/text";
import type { MobileAppSettings } from "@/types/app-api";
import type {
  NotificationCategory,
  NotificationParams,
  NotificationTarget,
  NotificationUserSettings,
  StoredNotification,
} from "@/types/notifications";

const DEFAULT_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const SEND_CHUNK = 100;
const RECEIPT_CHUNK = 300;
const RECEIPT_DELAY_MS = 15 * 60_000;
const TICKET_TTL_MS = 24 * 60 * 60_000;
const PUSH_TIMEOUT_MS = 15_000;

export type PushMessage = {
  to: string;
  title: string;
  subtitle?: string;
  body?: string;
  data: { v: 1; rid: string; nid: string | null; type: string; category: NotificationCategory; target: NotificationTarget | null };
  channelId: NotificationCategory;
  categoryId: "llmhub";
  priority: "high" | "default";
  interruptionLevel: "active" | "time-sensitive" | "passive";
  sound?: "default";
};

type Device = {
  id: string;
  token: string;
  registrationId: string;
  label: string;
  locale: string;
  platform: string | null;
};

type DeviceSession = {
  kind: string;
  secondFactor: string;
  createdAt: Date;
  expiresAt: Date;
  lastActive: Date;
  platform: string | null;
  sso: { refreshToken: string | null; validatedAt: Date } | null;
};

export function expoPushUrl(): string {
  return env.EXPO_PUSH_URL || DEFAULT_PUSH_URL;
}

export function expoReceiptsUrl(): string {
  const url = new URL(expoPushUrl());
  url.pathname = url.pathname.replace(/\/send\/?$/, "/getReceipts");
  return url.toString();
}

export function sessionPushable(session: DeviceSession, now: number): boolean {
  if (session.kind !== "app" || session.expiresAt.getTime() <= now) return false;
  if (session.lastActive.getTime() + APP_SESSION_IDLE_TTL_MS <= now) return false;
  if (session.secondFactor !== "SSO") return true;
  const due = ssoRecheckDueAt(session.sso, session.createdAt);
  return due === null || due.getTime() > now;
}

function minutesOf(clock: string): number {
  const [hours, minutes] = clock.split(":").map(Number);
  return (hours ?? 0) * 60 + (minutes ?? 0);
}

function localMinutes(now: Date, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
    const value = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
    return value("hour") * 60 + value("minute");
  } catch {
    return now.getUTCHours() * 60 + now.getUTCMinutes();
  }
}

export function pushSuppressed(settings: NotificationUserSettings, category: string, now: Date): boolean {
  if (category === "security") return false;
  if (settings.mutedUntil && Date.parse(settings.mutedUntil) > now.getTime()) return true;
  const quiet = settings.quietHours;
  if (!quiet.enabled) return false;
  const start = minutesOf(quiet.start);
  const end = minutesOf(quiet.end);
  if (start === end) return false;
  const current = localMinutes(now, quiet.timeZone);
  return start < end ? current >= start && current < end : current >= start || current < end;
}

export async function buildPushMessage(
  row: StoredNotification,
  device: Device,
  policy: Pick<MobileAppSettings, "push_detail">,
): Promise<PushMessage | null> {
  const spec = notificationSpec(row.type);
  if (!spec) return null;
  const locale: NotificationLocale = device.locale === "de" ? "de" : "en";
  const text = await notificationText(locale);
  const item = notificationItem(row, text);
  const params = item.params as NotificationParams;
  const minimal = policy.push_detail === "minimal";
  const title = minimal ? text.category(spec.category) : item.title;
  const android = device.platform === "android";
  const alerting = item.severity === "critical" || item.severity === "warning";
  return {
    to: device.token,
    title: android ? `${device.label}: ${title}` : title,
    ...(android ? {} : { subtitle: device.label }),
    ...(minimal || !item.body ? {} : { body: item.body }),
    data: { v: 1, rid: device.registrationId, nid: row.id || null, type: row.type, category: spec.category, target: item.target },
    channelId: spec.category,
    categoryId: "llmhub",
    priority: alerting ? "high" : "default",
    interruptionLevel: spec.category === "digest" ? "passive" : timeSensitive(row.type, params) ? "time-sensitive" : "active",
    ...(alerting ? { sound: "default" as const } : {}),
  };
}

type Ticket = { status: "ok"; id: string } | { status: "error"; message?: string; details?: { error?: string } };

async function postExpo(url: string, body: unknown, policy: Pick<MobileAppSettings, "expo_access_token">) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      ...(policy.expo_access_token ? { authorization: `Bearer ${policy.expo_access_token}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`expo push HTTP ${res.status}`);
  return (await res.json()) as { data?: unknown };
}

export async function sendMessages(
  batch: { message: PushMessage; deviceId: string; notificationId: string | null }[],
  policy: Pick<MobileAppSettings, "expo_access_token">,
): Promise<number> {
  let sent = 0;
  for (let index = 0; index < batch.length; index += SEND_CHUNK) {
    const chunk = batch.slice(index, index + SEND_CHUNK);
    const answer = await postExpo(
      expoPushUrl(),
      chunk.map((entry) => entry.message),
      policy,
    );
    const tickets = Array.isArray(answer.data) ? (answer.data as Ticket[]) : [];
    const gone: string[] = [];
    const accepted: { id: string; deviceId: string; notificationId: string | null }[] = [];
    chunk.forEach((entry, position) => {
      const ticket = tickets[position];
      if (ticket?.status === "ok" && typeof ticket.id === "string") {
        accepted.push({ id: ticket.id, deviceId: entry.deviceId, notificationId: entry.notificationId });
      } else if (ticket?.status === "error" && ticket.details?.error === "DeviceNotRegistered") {
        gone.push(entry.deviceId);
      }
    });
    if (accepted.length) await db.orm.public.PushTicket.createAndCount(accepted, { onConflict: "skip" });
    if (gone.length) await db.orm.public.PushDevice.where((device) => device.id.in(gone)).deleteAndCount();
    sent += accepted.length;
  }
  return sent;
}

export function pushDevices() {
  return db.orm.public.PushDevice.select("id", "userId", "sessionId", "token", "registrationId", "label", "locale").include(
    "session",
    (session) =>
      session
        .select("kind", "secondFactor", "createdAt", "expiresAt", "lastActive", "platform")
        .include("sso", (sso) => sso.select("refreshToken", "validatedAt")),
  );
}

export async function deliverPush(notificationIds: readonly string[], now = new Date()): Promise<number> {
  if (!notificationIds.length) return 0;
  const policy = await mobileAppSettings();
  if (!policy.enabled || !policy.push) return 0;
  const ids = [...notificationIds];
  const rows = await db.orm.public.Notification.where({ dismissedAt: null })
    .where((row) => row.id.in(ids))
    .all();
  const userIds = [...new Set(rows.map((row) => row.userId))];
  if (!userIds.length) return 0;
  const [devices, readers, silenced, settingsRows] = await Promise.all([
    pushDevices()
      .where((device) => device.userId.in(userIds))
      .all(),
    notificationReaders(userIds),
    db.orm.public.NotificationPreference.where({ push: false })
      .where((preference) => preference.userId.in(userIds))
      .select("userId", "category")
      .all(),
    db.orm.public.NotificationSettings.where((settings) => settings.userId.in(userIds)).all(),
  ]);
  const off = new Set(silenced.map((entry) => `${entry.userId}:${entry.category}`));
  const settings = new Map(settingsRows.map((row) => [row.userId, settingsOfRow(row)]));
  const batch: { message: PushMessage; deviceId: string; notificationId: string | null }[] = [];
  for (const row of rows) {
    const reader = readers.get(row.userId);
    if (!reader || !inReaderScope(reader, row) || off.has(`${row.userId}:${row.category}`)) continue;
    if (pushSuppressed(settings.get(row.userId) ?? settingsOfRow(null), row.category, now)) continue;
    for (const device of devices) {
      if (device.userId !== row.userId || !device.session || !sessionPushable(device.session, now.getTime())) continue;
      const message = await buildPushMessage(row, { ...device, platform: device.session.platform }, policy);
      if (message) batch.push({ message, deviceId: device.id, notificationId: row.id });
    }
  }
  return batch.length ? sendMessages(batch, policy) : 0;
}

export async function dispatchPush(notificationIds: readonly string[]): Promise<void> {
  if (!notificationIds.length) return;
  if (jobsEnabled()) {
    try {
      await enqueuePush({ ids: [...notificationIds] });
      return;
    } catch (err) {
      logger.warn("notification.push_enqueue_failed", errorFields(err));
    }
  }
  try {
    await deliverPush(notificationIds);
  } catch (err) {
    logger.warn("notification.push_failed", { count: notificationIds.length, ...errorFields(err) });
  }
}

export async function checkPushReceipts(now = new Date()): Promise<number> {
  const due = await db.orm.public.PushTicket.where((ticket) => ticket.createdAt.lt(new Date(now.getTime() - RECEIPT_DELAY_MS)))
    .select("id", "deviceId")
    .limit(RECEIPT_CHUNK * 10)
    .all();
  if (!due.length) return 0;
  const policy = await mobileAppSettings();
  let removed = 0;
  for (let index = 0; index < due.length; index += RECEIPT_CHUNK) {
    const chunk = due.slice(index, index + RECEIPT_CHUNK);
    const answer = await postExpo(expoReceiptsUrl(), { ids: chunk.map((ticket) => ticket.id) }, policy);
    const receipts = (answer.data && typeof answer.data === "object" ? answer.data : {}) as Record<string, Ticket>;
    const gone = chunk
      .filter((ticket) => {
        const receipt = receipts[ticket.id];
        return receipt?.status === "error" && receipt.details?.error === "DeviceNotRegistered";
      })
      .map((ticket) => ticket.deviceId);
    if (gone.length) removed += await db.orm.public.PushDevice.where((device) => device.id.in(gone)).deleteAndCount();
    const answered = chunk.filter((ticket) => receipts[ticket.id]).map((ticket) => ticket.id);
    if (answered.length) await db.orm.public.PushTicket.where((ticket) => ticket.id.in(answered)).deleteAndCount();
  }
  await db.orm.public.PushTicket.where((ticket) => ticket.createdAt.lt(new Date(now.getTime() - TICKET_TTL_MS))).deleteAndCount();
  return removed;
}
