import "server-only";
import prisma from "@/lib/db/prisma";

const PURGE_CHUNK = 1_000;
export const CONNECT_LATE_WRITES_MS = 60 * 60_000;
export const SHARE_DELETE_ACTION = "connect_share.delete";

async function deleteInChunks(
  load: () => Promise<{ id: string }[]>,
  remove: (ids: string[]) => Promise<{ count: number }>,
): Promise<number> {
  let removed = 0;
  for (;;) {
    const ids = (await load()).map((row) => row.id);
    if (!ids.length) return removed;
    removed += (await remove(ids)).count;
    if (ids.length < PURGE_CHUNK) return removed;
  }
}

export async function purgeShareActivity(keyIds: readonly string[]): Promise<number> {
  const ids = [...new Set(keyIds.filter(Boolean))];
  if (!ids.length) return 0;
  const byKey = { keyId: { in: ids } };
  const held = { entityType: "key", entityId: { in: ids } };
  const logs = await deleteInChunks(
    () => prisma.requestLog.findMany({ where: byKey, select: { id: true }, take: PURGE_CHUNK }),
    (chunk) => prisma.requestLog.deleteMany({ where: { id: { in: chunk } } }),
  );
  const spend = await deleteInChunks(
    () => prisma.spendEvent.findMany({ where: byKey, select: { id: true }, take: PURGE_CHUNK }),
    (chunk) => prisma.spendEvent.deleteMany({ where: { id: { in: chunk } } }),
  );
  const rest = await prisma.$transaction([
    prisma.usageDaily.deleteMany({ where: byKey }),
    prisma.usageLabelDaily.deleteMany({ where: byKey }),
    prisma.budgetHold.deleteMany({ where: held }),
    prisma.tempBudget.deleteMany({ where: held }),
  ]);
  return rest.reduce((sum, result) => sum + result.count, logs + spend);
}

function deletedKeyId(beforeJson: string): string {
  try {
    const before: unknown = JSON.parse(beforeJson);
    const keyId = before && typeof before === "object" ? (before as Record<string, unknown>).keyId : undefined;
    return typeof keyId === "string" ? keyId : "";
  } catch {
    return "";
  }
}

export async function purgeLateShareActivity(now = Date.now()): Promise<number> {
  const deleted = await prisma.gatewayAuditLog.findMany({
    where: { objectType: "connect_share", action: SHARE_DELETE_ACTION, createdAt: { gte: new Date(now - CONNECT_LATE_WRITES_MS) } },
    select: { beforeJson: true },
  });
  const keyIds = [...new Set(deleted.map((row) => deletedKeyId(row.beforeJson)).filter(Boolean))];
  if (!keyIds.length) return 0;
  const [log, usage] = await Promise.all([
    prisma.requestLog.findFirst({ where: { keyId: { in: keyIds } }, select: { id: true } }),
    prisma.spendEvent.findFirst({ where: { keyId: { in: keyIds } }, select: { id: true } }),
  ]);
  return log || usage ? purgeShareActivity(keyIds) : 0;
}
