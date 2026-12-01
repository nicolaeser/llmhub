import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import prisma from "@/lib/db/prisma";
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

async function upgradeRoles(db: Prisma.TransactionClient): Promise<number> {
  const roles = await db.role.findMany({
    where: { permissions: { hasSome: SUCCESSORS.map(([from]) => from) } },
    select: { id: true, permissions: true, revision: true },
  });
  let upgraded = 0;
  for (const role of roles) {
    const next = withKnowledgePermissions(role.permissions);
    if (!next) continue;
    const { count } = await db.role.updateMany({
      where: { id: role.id, revision: role.revision },
      data: { permissions: next, revision: { increment: 1 } },
    });
    upgraded += count;
  }
  return upgraded;
}

export async function adoptKnowledgePermissions(db: Prisma.TransactionClient = prisma): Promise<number> {
  if (await db.setting.findUnique({ where: { key: KNOWLEDGE_PERMISSIONS_ADOPTED } })) return 0;
  const upgraded = await upgradeRoles(db);
  await db.setting.upsert({
    where: { key: KNOWLEDGE_PERMISSIONS_ADOPTED },
    update: {},
    create: { key: KNOWLEDGE_PERMISSIONS_ADOPTED, value: "1" },
  });
  return upgraded;
}
