import "server-only";
import db from "@/lib/db/prisma";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { ApiProblem } from "@/lib/http/problem";
import { notificationText, type NotificationText } from "@/lib/notifications/text";
import { visibleNotification } from "@/lib/notifications/audience";
import type { RowFilter } from "@/lib/gateway/request-logs/request-log-where";
import type { AuthenticatedSession } from "@/types/auth";
import {
  NOTIFICATION_TARGET_KINDS,
  type NotificationCategory,
  type NotificationItem,
  type NotificationPage,
  type NotificationParams,
  type NotificationReader,
  type NotificationSeverity,
  type NotificationTarget,
  type NotificationTargetKind,
  type StoredNotification,
} from "@/types/notifications";


export function readerOfSession(session: AuthenticatedSession): NotificationReader {
  return {
    id: session.user.id,
    orgId: session.user.orgId ?? null,
    isOwner: session.isOwner,
    blocked: false,
    permissions: [...session.permissions],
  };
}

export function encodeNotificationCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(`${row.createdAt.toISOString()}|${row.id}`, "utf8").toString("base64url");
}

export function decodeNotificationCursor(value: string): { createdAt: Date; id: string } {
  const [at, id] = Buffer.from(value, "base64url").toString("utf8").split("|");
  const createdAt = new Date(at ?? "");
  if (!id || Number.isNaN(createdAt.getTime())) throw new ApiProblem("VALIDATION", "the cursor is not valid");
  return { createdAt, id };
}

function targetOf(row: StoredNotification): NotificationTarget | null {
  if (!row.subjectType || !NOTIFICATION_TARGET_KINDS.includes(row.subjectType as NotificationTargetKind)) return null;
  const raw = row.subjectParams && typeof row.subjectParams === "object" ? (row.subjectParams as Record<string, unknown>) : {};
  const params = Object.fromEntries(
    Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  return {
    kind: row.subjectType as NotificationTargetKind,
    id: row.subjectId,
    ...(Object.keys(params).length ? { params } : {}),
  };
}

export function notificationItem(row: StoredNotification, text: NotificationText): NotificationItem {
  const params = (row.params && typeof row.params === "object" ? row.params : {}) as NotificationParams;
  const { title, body } = text.render(row.type, params);
  return {
    id: row.id,
    category: row.category as NotificationCategory,
    type: row.type,
    severity: row.severity as NotificationSeverity,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
    title,
    body,
    params,
    target: targetOf(row),
  };
}

type Cursor = { createdAt: Date; id: string };

function olderThan(cursor: Cursor): RowFilter<"Notification"> {
  return (row, { fns }) =>
    fns.or(row.createdAt.lt(cursor.createdAt), fns.and(row.createdAt.eq(cursor.createdAt), row.id.lt(cursor.id)));
}

function newerThan(cursor: Cursor): RowFilter<"Notification"> {
  return (row, { fns }) =>
    fns.or(row.createdAt.gt(cursor.createdAt), fns.and(row.createdAt.eq(cursor.createdAt), row.id.gt(cursor.id)));
}

function visibleRows(session: AuthenticatedSession) {
  return db.orm.public.Notification.where(visibleNotification(readerOfSession(session)));
}

export async function loadNotificationPage(
  session: AuthenticatedSession,
  query: { limit: number; before?: string; after?: string },
): Promise<NotificationPage> {
  const take = query.limit + 1;
  const after = query.after ? decodeNotificationCursor(query.after) : null;
  const before = query.before ? decodeNotificationCursor(query.before) : null;
  const [rows, newest, unread, text] = await Promise.all([
    after
      ? visibleRows(session)
          .where(newerThan(after))
          .orderBy([(row) => row.createdAt.asc(), (row) => row.id.asc()])
          .limit(take)
          .all()
      : (before ? visibleRows(session).where(olderThan(before)) : visibleRows(session))
          .orderBy([(row) => row.createdAt.desc(), (row) => row.id.desc()])
          .limit(take)
          .all(),
    visibleRows(session)
      .select("id", "createdAt")
      .orderBy([(row) => row.createdAt.desc(), (row) => row.id.desc()])
      .first(),
    unreadCount(session),
    notificationText("en"),
  ]);
  const more = rows.length > query.limit;
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((row) => notificationItem(row, text)),
    unread,
    head: newest ? encodeNotificationCursor(newest) : null,
    next: !after && more && last ? encodeNotificationCursor(last) : null,
    more: Boolean(after) && more,
  };
}

async function unreadCount(session: AuthenticatedSession): Promise<number> {
  const { unread } = await visibleRows(session)
    .where({ readAt: null })
    .aggregate((aggregate) => ({ unread: aggregate.count() }));
  return unread;
}

export async function markNotificationsRead(
  session: AuthenticatedSession,
  input: { ids?: string[]; all?: true },
): Promise<{ unread: number }> {
  const ids = input.ids;
  const unread = visibleRows(session).where({ readAt: null });
  await (ids ? unread.where((row) => row.id.in(ids)) : unread).updateAndCount({ readAt: new Date() });
  return { unread: await unreadCount(session) };
}

export async function dismissNotification(session: AuthenticatedSession, id: string): Promise<void> {
  const now = new Date();
  const count = await db.orm.public.Notification.where({ id, userId: session.user.id, dismissedAt: null }).updateAndCount({
    dismissedAt: now,
    readAt: now,
  });
  if (!count) throw new ApiProblem("NOT_FOUND", "notification not found");
}

export function categoryAvailable(session: AuthenticatedSession, category: NotificationCategory): boolean {
  const platform = !session.user.orgId;
  const has = (permission: (typeof PERMISSIONS)[keyof typeof PERMISSIONS]) => hasPerm(session.permissions, permission);
  switch (category) {
    case "limits":
    case "providers":
      return platform && has(PERMISSIONS.PROVIDERS_READ);
    case "traffic":
      return platform && has(PERMISSIONS.SPEND_READ_ALL);
    case "models":
      return platform && has(PERMISSIONS.MODELS_READ);
    case "updates":
    case "system":
      return platform && has(PERMISSIONS.SETTINGS_READ);
    case "safety":
      return has(PERMISSIONS.SPEND_READ_ALL);
    case "digest":
      return has(PERMISSIONS.SPEND_READ);
    default:
      return true;
  }
}
