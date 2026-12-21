import "server-only";
import db from "@/lib/db/prisma";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { notificationSpec } from "@/lib/notifications/catalog";
import { resolveRecipients, type Recipient } from "@/lib/notifications/audience";
import { dispatchPush } from "@/lib/notifications/push";
import type { JsonValue } from "@/lib/db/types";
import type { NotificationDraft } from "@/types/notifications";

export type NotificationEntry = { draft: NotificationDraft; recipients: Recipient[] };

type NotificationRow = {
  userId: string;
  category: string;
  type: string;
  severity: string;
  params: JsonValue;
  subjectType: string;
  subjectId: string;
  subjectParams: JsonValue;
  orgId: string | null;
  permission: string | null;
  dedupeKey: string;
};

async function silencedUsers(category: string, userIds: string[]): Promise<Set<string>> {
  if (category === "security" || !userIds.length) return new Set();
  const rows = await db.orm.public.NotificationPreference.where({ category, inApp: false })
    .where((row) => row.userId.in(userIds))
    .select("userId")
    .all();
  return new Set(rows.map((row) => row.userId));
}

function rowsFor(entry: NotificationEntry, silenced: Set<string>): NotificationRow[] {
  const spec = notificationSpec(entry.draft.type);
  if (!spec) return [];
  const { draft } = entry;
  return entry.recipients
    .filter((recipient) => !silenced.has(recipient.userId))
    .map((recipient) => ({
      userId: recipient.userId,
      category: spec.category,
      type: draft.type,
      severity: draft.severity ?? spec.severity,
      params: draft.params as JsonValue,
      subjectType: draft.target?.kind ?? "",
      subjectId: draft.target?.id ?? "",
      subjectParams: (draft.target?.params ?? {}) as JsonValue,
      orgId: recipient.orgId,
      permission: recipient.permission,
      dedupeKey: draft.dedupeKey,
    }));
}

export async function writeNotifications(entries: NotificationEntry[]): Promise<string[]> {
  const data: NotificationRow[] = [];
  for (const entry of entries) {
    const spec = notificationSpec(entry.draft.type);
    if (!spec) {
      logger.warn("notification.unknown_type", { type: entry.draft.type });
      continue;
    }
    const silenced = await silencedUsers(
      spec.category,
      entry.recipients.map((recipient) => recipient.userId),
    );
    data.push(...rowsFor(entry, silenced));
  }
  if (!data.length) return [];
  const created = await db.orm.public.Notification.select("id").createAll(data, {
    onConflict: "skip",
    conflictOn: ["userId", "dedupeKey"],
  });
  const ids = created.map((row) => row.id);
  await dispatchPush(ids);
  return ids;
}

export async function publishNotifications(drafts: NotificationDraft | readonly NotificationDraft[]): Promise<number> {
  const list = Array.isArray(drafts) ? drafts : [drafts as NotificationDraft];
  try {
    const entries: NotificationEntry[] = [];
    for (const draft of list) entries.push({ draft, recipients: await resolveRecipients(draft.audience) });
    return (await writeNotifications(entries)).length;
  } catch (err) {
    logger.error("notification.publish_failed", { types: list.map((draft) => draft.type).join(","), ...errorFields(err) });
    return 0;
  }
}
