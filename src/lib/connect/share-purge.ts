import "server-only";
import db from "@/lib/db/prisma";

const PURGE_CHUNK = 1_000;
export const CONNECT_LATE_WRITES_MS = 60 * 60_000;
export const SHARE_DELETE_ACTION = "connect_share.delete";

async function deleteInChunks(load: () => Promise<{ id: string }[]>, remove: (ids: string[]) => Promise<number>): Promise<number> {
  let removed = 0;
  for (;;) {
    const ids = (await load()).map((row) => row.id);
    if (!ids.length) return removed;
    removed += await remove(ids);
    if (ids.length < PURGE_CHUNK) return removed;
  }
}

export async function purgeShareActivity(keyIds: readonly string[]): Promise<number> {
  const ids = [...new Set(keyIds.filter(Boolean))];
  if (!ids.length) return 0;
  const logs = await deleteInChunks(
    async () =>
      await db.orm.public.RequestLog.where((log) => log.keyId.in(ids))
        .select("id")
        .limit(PURGE_CHUNK)
        .all(),
    (chunk) => db.orm.public.RequestLog.where((log) => log.id.in(chunk)).deleteAndCount(),
  );
  const spend = await deleteInChunks(
    async () =>
      await db.orm.public.SpendEvent.where((event) => event.keyId.in(ids))
        .select("id")
        .limit(PURGE_CHUNK)
        .all(),
    (chunk) => db.orm.public.SpendEvent.where((event) => event.id.in(chunk)).deleteAndCount(),
  );
  const rest = await db.transaction(async (tx) => {
    const usage = await tx.orm.public.UsageDaily.where((row) => row.keyId.in(ids)).deleteAndCount();
    const labels = await tx.orm.public.UsageLabelDaily.where((row) => row.keyId.in(ids)).deleteAndCount();
    const holds = await tx.orm.public.BudgetHold.where({ entityType: "key" })
      .where((hold) => hold.entityId.in(ids))
      .deleteAndCount();
    const budgets = await tx.orm.public.TempBudget.where({ entityType: "key" })
      .where((budget) => budget.entityId.in(ids))
      .deleteAndCount();
    return usage + labels + holds + budgets;
  });
  return rest + logs + spend;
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
  const deleted = await db.orm.public.GatewayAuditLog.where({ objectType: "connect_share", action: SHARE_DELETE_ACTION })
    .where((entry) => entry.createdAt.gte(new Date(now - CONNECT_LATE_WRITES_MS)))
    .select("beforeJson")
    .all();
  const keyIds = [...new Set(deleted.map((row) => deletedKeyId(row.beforeJson)).filter(Boolean))];
  if (!keyIds.length) return 0;
  const [log, usage] = await Promise.all([
    db.orm.public.RequestLog.where((entry) => entry.keyId.in(keyIds))
      .select("id")
      .first(),
    db.orm.public.SpendEvent.where((event) => event.keyId.in(keyIds))
      .select("id")
      .first(),
  ]);

  return log || usage ? purgeShareActivity(keyIds) : 0;
}
