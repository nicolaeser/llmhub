import "server-only";
import db from "@/lib/db/prisma";
import { effectivePermissions, hasPerm } from "@/lib/auth/permissions";
import type { RowFilter } from "@/lib/gateway/request-logs/request-log-where";
import type { Permission } from "@/types/auth";
import type { NotificationAudience, NotificationReader } from "@/types/notifications";

export type Recipient = { userId: string; permission: Permission | null; orgId: string | null };

type ReaderRow = {
  id: string;
  orgId: string | null;
  isOwner: boolean;
  blocked: boolean;
  role: { permissions: unknown } | null;
};

function readerRows() {
  return db.orm.public.User.select("id", "orgId", "isOwner", "blocked").include("role", (role) => role.select("permissions"));
}

function toReader(row: ReaderRow): NotificationReader {
  return {
    id: row.id,
    orgId: row.orgId,
    isOwner: row.isOwner,
    blocked: row.blocked,
    permissions: effectivePermissions({
      isOwner: row.isOwner,
      rolePermissions: row.role?.permissions ?? [],
      orgId: row.orgId,
    }),
  };
}

export async function notificationReader(userId: string): Promise<NotificationReader | null> {
  const row = await readerRows().where({ id: userId }).first();
  return row ? toReader(row) : null;
}

export async function notificationReaders(userIds: readonly string[]): Promise<Map<string, NotificationReader>> {
  if (!userIds.length) return new Map();
  const ids = [...new Set(userIds)];
  const rows = await readerRows()
    .where((user) => user.id.in(ids))
    .all();
  return new Map(rows.map((row) => [row.id, toReader(row)]));
}

export function inReaderScope(reader: NotificationReader, row: { permission: string | null; orgId: string | null }) {
  if (reader.blocked) return false;
  if (row.permission === null) return true;
  if (!hasPerm(reader.permissions, row.permission as Permission)) return false;
  return reader.orgId === null || row.orgId === reader.orgId;
}

export function visibleNotification(reader: NotificationReader): RowFilter<"Notification"> {
  const permissions = [...reader.permissions];
  const orgId = reader.orgId;
  return (row, { fns }) => {
    const held = permissions.length
      ? [orgId === null ? row.permission.in(permissions) : fns.and(row.permission.in(permissions), row.orgId.eq(orgId))]
      : [];
    return fns.and(row.userId.eq(reader.id), row.dismissedAt.isNull(), fns.or(row.permission.isNull(), ...held));
  };
}

function inAudienceScope(reader: NotificationReader, audience: Extract<NotificationAudience, { kind: "permission" }>) {
  if (reader.blocked || !hasPerm(reader.permissions, audience.permission)) return false;
  if (reader.orgId === null) return true;
  if (audience.platformOnly) return false;
  return audience.orgId !== null && reader.orgId === audience.orgId;
}

export async function activeReaders(): Promise<NotificationReader[]> {
  const rows = await readerRows().where({ blocked: false }).all();
  return rows.map(toReader);
}

export function recipientsAmong(readers: readonly NotificationReader[], audience: NotificationAudience): Recipient[] {
  const byId = new Map(readers.map((reader) => [reader.id, reader]));
  if (audience.kind === "self") {
    const self = byId.get(audience.userId);
    return self && !self.blocked ? [{ userId: self.id, permission: null, orgId: null }] : [];
  }
  const excluded = new Set(audience.exclude ?? []);
  const recipients = new Map<string, Recipient>();
  for (const reader of readers) {
    if (excluded.has(reader.id) || !inAudienceScope(reader, audience)) continue;
    recipients.set(reader.id, { userId: reader.id, permission: audience.permission, orgId: audience.orgId });
  }
  for (const ownerId of audience.owners ?? []) {
    const owner = byId.get(ownerId);
    if (!owner || owner.blocked || excluded.has(owner.id)) continue;
    recipients.set(owner.id, { userId: owner.id, permission: null, orgId: audience.orgId });
  }
  return [...recipients.values()];
}

export async function resolveRecipients(audience: NotificationAudience): Promise<Recipient[]> {
  if (audience.kind === "self") {
    const reader = await notificationReader(audience.userId);
    return reader ? recipientsAmong([reader], audience) : [];
  }
  const orgId = audience.platformOnly ? null : audience.orgId;
  const owners = audience.owners ?? [];
  const candidates = await readerRows()
    .where({ blocked: false })
    .where((user, { fns }) =>
      fns.or(
        orgId === null ? user.orgId.isNull() : fns.or(user.orgId.isNull(), user.orgId.eq(orgId)),
        ...(owners.length ? [user.id.in(owners)] : []),
      ),
    )
    .all();
  return recipientsAmong(candidates.map(toReader), audience);
}
