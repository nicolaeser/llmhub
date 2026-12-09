import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";
import { arrays, atomic } from "@/lib/db/sql";
import { textList } from "@/lib/utils/lists";
import { permissionList, sortPermissions } from "@/lib/auth/permissions";
import type { Permission } from "@/types/auth";

export const KNOWLEDGE_PERMISSIONS_ADOPTED = "knowledge_permissions_adopted";

const SUCCESSORS: readonly (readonly [Permission, Permission])[] = [
  ["tenancy:read", "knowledge:read"],
  ["tenancy:manage", "knowledge:manage"],
];

export function withKnowledgePermissions(stored: readonly string[]): Permission[] | null {
  const held = permissionList(stored);
  const added = SUCCESSORS.filter(([from, to]) => held.includes(from) && !held.includes(to)).map(([, to]) => to);
  return added.length ? sortPermissions([...held, ...added]) : null;
}

async function upgradeRoles(q: Queryable): Promise<number> {
  const roles = await q.orm.public.Role.where((role, { fns }) =>
    arrays.hasSome(
      fns,
      role.permissions,
      SUCCESSORS.map(([from]) => from),
    ),
  )
    .select("id", "permissions", "revision")
    .all();
  let upgraded = 0;
  for (const role of roles) {
    const next = withKnowledgePermissions(textList(role.permissions));
    if (!next) continue;
    upgraded += await atomic.increment(q, "Role", { id: role.id, revision: role.revision }, { revision: 1 }, { permissions: next });
  }
  return upgraded;
}

export async function adoptKnowledgePermissions(q: Queryable = db): Promise<number> {
  if (await q.orm.public.Setting.where({ key: KNOWLEDGE_PERMISSIONS_ADOPTED }).first()) return 0;
  const upgraded = await upgradeRoles(q);
  await q.orm.public.Setting.createAndCount([{ key: KNOWLEDGE_PERMISSIONS_ADOPTED, value: "1" }], { onConflict: "skip" });
  return upgraded;
}
