import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";
import { atomic } from "@/lib/db/sql";
import { textList } from "@/lib/utils/lists";
import { PERMISSIONS, permissionList, sortPermissions } from "@/lib/auth/permissions";
import type { Permission } from "@/types/auth";

export const CHAT_PERMISSION_ADOPTED = "chat_permission_adopted";

export function withChatPermission(stored: readonly string[]): Permission[] | null {
  const held = permissionList(stored);
  if (held.includes(PERMISSIONS.CHAT_USE)) return null;
  return sortPermissions([...held, PERMISSIONS.CHAT_USE]);
}

async function upgradeRoles(q: Queryable): Promise<number> {
  const roles = await q.orm.public.Role.select("id", "permissions", "revision").all();
  let upgraded = 0;
  for (const role of roles) {
    const next = withChatPermission(textList(role.permissions));
    if (!next) continue;
    upgraded += await atomic.increment(q, "Role", { id: role.id, revision: role.revision }, { revision: 1 }, { permissions: next });
  }
  return upgraded;
}

export async function adoptChatPermission(q: Queryable = db): Promise<number> {
  if (await q.orm.public.Setting.where({ key: CHAT_PERMISSION_ADOPTED }).first()) return 0;
  const upgraded = await upgradeRoles(q);
  await q.orm.public.Setting.createAndCount([{ key: CHAT_PERMISSION_ADOPTED, value: "1" }], { onConflict: "skip" });
  return upgraded;
}
