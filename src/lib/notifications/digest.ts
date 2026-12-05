import "server-only";
import db from "@/lib/db/prisma";
import { effectivePermissions, hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { loadUsageFor } from "@/lib/usage/dashboard";
import { visibleNotification } from "@/lib/notifications/audience";
import { writeNotifications } from "@/lib/notifications/publish";
import type { Row } from "@/lib/db/types";
import type { AuthenticatedSession } from "@/types/auth";
import type { NotificationReader } from "@/types/notifications";

export const DIGEST_HOUR = 7;
const TOP = 3;

type LocalDay = { key: string; hour: number; weekday: number };

export function localDay(at: Date, timeZone: string): LocalDay {
  let zone = timeZone;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    zone = "UTC";
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(at);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  return {
    key: `${part("year")}-${part("month")}-${part("day")}`,
    hour: Number(part("hour")),
    weekday: weekdays.indexOf(part("weekday")) + 1,
  };
}

export function digestDue(
  mode: string,
  timeZone: string,
  sentAt: Date | null,
  now: Date,
): { period: string; days: number } | null {
  if (mode !== "daily" && mode !== "weekly") return null;
  const today = localDay(now, timeZone);
  if (today.hour < DIGEST_HOUR) return null;
  if (mode === "weekly" && today.weekday !== 1) return null;
  if (sentAt && localDay(sentAt, timeZone).key === today.key) return null;
  return { period: today.key, days: mode === "daily" ? 2 : 7 };
}

function digestPrincipal(user: Row<"User">, rolePermissions: unknown): AuthenticatedSession {
  return {
    error: false,
    sessionId: `digest:${user.id}`,
    user,
    isOwner: user.isOwner,
    role: null,
    permissions: effectivePermissions({ isOwner: user.isOwner, rolePermissions, orgId: user.orgId }),
    secondFactor: "TOTP",
    ipAddress: null,
    userAgent: null,
    workspaceOrgId: null,
  };
}

export async function sendDigests(now = new Date()): Promise<number> {
  const candidates = await db.orm.public.NotificationSettings.where((row) => row.digest.in(["daily", "weekly"]))
    .where((row) => row.user.some((user) => user.blocked.eq(false)))
    .include("user", (user) => user.include("role", (role) => role.select("permissions")))
    .all();
  let sent = 0;
  for (const settings of candidates) {
    const due = digestDue(settings.digest, settings.quietTimeZone, settings.digestSentAt, now);
    if (!due) continue;
    if (!settings.user) continue;
    const { role, ...row } = settings.user;
    const principal = digestPrincipal(row, role?.permissions ?? []);
    if (!hasPerm(principal.permissions, PERMISSIONS.SPEND_READ)) continue;
    const usage = await loadUsageFor(principal, { days: due.days });
    const reader: NotificationReader = {
      id: row.id,
      orgId: row.orgId,
      isOwner: row.isOwner,
      blocked: false,
      permissions: principal.permissions,
    };
    const from = new Date(now.getTime() - due.days * 86_400_000);
    const { incidents } = await db.orm.public.Notification.where(visibleNotification(reader))
      .where({ severity: "critical" })
      .where((notification) => notification.createdAt.gte(from))
      .aggregate((aggregate) => ({ incidents: aggregate.count() }));
    const type = settings.digest === "daily" ? "digest_daily" : "digest_weekly";
    const ids = await writeNotifications([
      {
        draft: {
          type,
          params: {
            from: from.toISOString(),
            to: now.toISOString(),
            spend: Math.round(usage.spend * 100) / 100,
            requests: usage.count,
            errorRatePct: usage.count ? Math.round((usage.errors / usage.count) * 1000) / 10 : 0,
            topModels: usage.byModel.slice(0, TOP).map((entry) => ({ alias: entry.name, spend: Math.round(entry.spend * 100) / 100 })),
            topKeys: usage.byKey
              .slice(0, TOP)
              .map((entry) => ({ alias: usage.names[entry.name] ?? entry.name, spend: Math.round(entry.spend * 100) / 100 })),
            incidents,
          },
          target: { kind: "usage", id: "" },
          audience: { kind: "self", userId: row.id },
          dedupeKey: `${type}:${due.period}`,
        },
        recipients: [{ userId: row.id, permission: PERMISSIONS.SPEND_READ, orgId: row.orgId }],
      },
    ]);
    await db.orm.public.NotificationSettings.where({ userId: row.id }).updateAndCount({ digestSentAt: now });
    sent += ids.length;
  }
  return sent;
}
