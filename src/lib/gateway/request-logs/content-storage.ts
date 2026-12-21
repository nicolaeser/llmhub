import "server-only";

import db, { SERIALIZABLE } from "@/lib/db/prisma";
import { acquireLease, releaseLease } from "@/lib/jobs/lease";
import { contentSizeBytes, utcDayStart } from "./content-size";
import type { ContentStorage, ContentStoragePolicy } from "@/types/logs";

export const CONTENT_STORAGE_LEASE = "content_storage_lock";
const CONTENT_BACKFILL_BATCH = 25;
const CONTENT_PRUNE_BATCH = 1_000;
const MAINTENANCE_BUDGET_MS = 3_000;
const MAX_BATCHES = 40;

export async function contentStorage(): Promise<ContentStorage> {
  const [measured, pending] = await Promise.all([
    db.orm.public.RequestLogContent.aggregate((aggregate) => ({ sizeBytes: aggregate.sum("sizeBytes") })),
    db.orm.public.RequestLogContent.where({ sizeBytes: null }).aggregate((aggregate) => ({ rows: aggregate.count() })),
  ]);
  return { contentBytes: measured.sizeBytes ?? 0, pendingRows: pending.rows };
}

export async function backfillContentSizes(deadline = Date.now() + MAINTENANCE_BUDGET_MS): Promise<number> {
  let measured = 0;
  for (let batch = 0; batch < MAX_BATCHES && Date.now() < deadline; batch += 1) {
    const rows = await db.orm.public.RequestLogContent.select("logId", "createdAt", "request", "response")
      .where({ sizeBytes: null })
      .orderBy([(content) => content.createdAt.asc(), (content) => content.logId.asc()])
      .limit(CONTENT_BACKFILL_BATCH)
      .all();
    for (const row of rows) {
      if (Date.now() >= deadline) return measured;
      measured += await db.orm.public.RequestLogContent.where({ logId: row.logId, createdAt: row.createdAt, sizeBytes: null }).updateAndCount({
        sizeBytes: contentSizeBytes(row.request, row.response),
      });
    }
    if (rows.length < CONTENT_BACKFILL_BATCH) break;
  }
  return measured;
}

async function pruneContentBatch(policy: ContentStoragePolicy): Promise<number> {
  if (!policy.cutoff || policy.maxBytes <= 0) return 0;
  const today = utcDayStart(policy.now);
  const cutoff = policy.cutoff < today ? policy.cutoff : today;
  return db.transaction(
    async (tx) => {
      const pending = await tx.orm.public.RequestLogContent.where({ sizeBytes: null }).aggregate((aggregate) => ({ rows: aggregate.count() }));
      if (pending.rows) return 0;
      const total = await tx.orm.public.RequestLogContent.aggregate((aggregate) => ({ sizeBytes: aggregate.sum("sizeBytes") }));
      let excess = (total.sizeBytes ?? 0) - policy.maxBytes;
      if (excess <= 0) return 0;
      const rows = await tx.orm.public.RequestLogContent.select("logId", "createdAt", "sizeBytes")
        .where((content) => content.createdAt.lt(cutoff))
        .orderBy([(content) => content.createdAt.asc(), (content) => content.logId.asc()])
        .limit(CONTENT_PRUNE_BATCH)
        .all();
      const keys: { logId: string; createdAt: Date }[] = [];
      for (const row of rows) {
        if (excess <= 0) break;
        keys.push({ logId: row.logId, createdAt: row.createdAt });
        excess -= row.sizeBytes ?? 0;
      }
      if (!keys.length) return 0;
      return tx.orm.public.RequestLogContent.where((content, { fns }) =>
        fns.and(
          content.createdAt.lt(cutoff),
          fns.or(...keys.map((key) => fns.and(content.logId.eq(key.logId), content.createdAt.eq(key.createdAt)))),
        ),
      ).deleteAndCount();
    },
    { ...SERIALIZABLE, timeout: 5_000 },
  );
}

export async function maintainContentStorage(policy: ContentStoragePolicy): Promise<number> {
  const token = await acquireLease(CONTENT_STORAGE_LEASE, 50_000);
  if (!token) return 0;
  try {
    const deadline = Date.now() + MAINTENANCE_BUDGET_MS;
    await backfillContentSizes(deadline);
    let pruned = 0;
    for (let batch = 0; batch < MAX_BATCHES && Date.now() < deadline; batch += 1) {
      const count = await pruneContentBatch(policy);
      pruned += count;
      if (count < CONTENT_PRUNE_BATCH) break;
    }
    return pruned;
  } finally {
    await releaseLease(CONTENT_STORAGE_LEASE, token);
  }
}
