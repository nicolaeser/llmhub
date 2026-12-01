import "server-only";

import db from "@/lib/db/prisma";
import { logger } from "@/lib/logging/logger";
import type { VectorRuntime } from "@/lib/rag/vector-db/client";
import { classifyVectorError, VectorAbort } from "@/lib/rag/vector-db/errors";
import { forgetVectorHealth, indexedMainChunks } from "@/lib/rag/vector-db/health";
import { ensureSchema } from "@/lib/rag/vector-db/schema";
import {
  CLEAR_DIRTY_SQL,
  DIRTY_PREFIX,
  CONFIRMED_CHUNKS_SQL,
  DIRTY_STORES_SQL,
  KEYED_FILE_STATES_SQL,
  META_READ_SQL,
  META_WRITE_SQL,
  ORPHAN_PAGE_SQL,
  servableDims,
  UNCONFIRMED_FILES_SQL,
} from "@/lib/rag/vector-db/sql";
import { confirmFiles, dropFiles, mirrorFile, type ConfirmCandidate } from "@/lib/rag/vector-db/writer";
import type { BackfillProgress } from "@/types/vector-index";

const TICK_BUDGET_MS = 15_000;
const CHUNKS_PER_TICK = 5_000;
const FILES_PER_PAGE = 100;
const ORPHAN_PAGE = 500;
const ORPHAN_STALE_MS = 30 * 60_000;
const FULL_PASS_INTERVAL_MS = 60 * 60_000;
const CONFIRM_PAGE = 200;
const BACKFILL_CURSOR = "backfill_cursor";
const ORPHAN_CURSOR = "orphan_cursor";
const FULL_PASS_AT = "backfill_full_pass_at";
const PASS_WORK = "backfill_pass_work";
const IDLE_GAP = "backfill_idle_gap";
const DIRTY_STORES_PER_TICK = 5;

type Cursor = { storeId: string; fileId: string } | null;

type MainFile = { storeId: string; fileId: string; dims: number; stamp: number; chunkCount: number };

function fileKey(storeId: string, fileId: string): string {
  return `${storeId}\u0000${fileId}`;
}

async function readMeta(runtime: VectorRuntime, key: string): Promise<string> {
  const result = await runtime.db.query(META_READ_SQL, [key]);
  return String(result.rows[0]?.value ?? "");
}

async function writeMeta(runtime: VectorRuntime, key: string, value: string): Promise<void> {
  await runtime.db.query(META_WRITE_SQL, [key, value]);
}

export function parseCursor(raw: string): Cursor {
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && "storeId" in value && "fileId" in value) {
      const { storeId, fileId } = value;
      if (typeof storeId === "string" && typeof fileId === "string") return { storeId, fileId };
    }
  } catch {
    return null;
  }
  return null;
}

function groupByStore<T extends { storeId: string; fileId: string }>(rows: T[]): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const row of rows) grouped.set(row.storeId, [...(grouped.get(row.storeId) ?? []), row.fileId]);
  return grouped;
}

export async function sweepOrphans(runtime: VectorRuntime, now: Date): Promise<number> {
  const cursor = parseCursor(await readMeta(runtime, ORPHAN_CURSOR));
  const page = await runtime.db.query(ORPHAN_PAGE_SQL, [cursor?.storeId ?? "", cursor?.fileId ?? "", ORPHAN_PAGE]);
  const rows = page.rows.map((row) => ({
    storeId: String(row.store_id),
    fileId: String(row.file_id),
    updatedAt: new Date(String(row.updated_at)).getTime(),
  }));
  if (!rows.length) {
    await writeMeta(runtime, ORPHAN_CURSOR, "");
    return 0;
  }
  const groups = [...groupByStore(rows)];
  const main = await db.orm.public.VectorStoreFile.where((file, { fns }) =>
    fns.or(...groups.map(([storeId, fileIds]) => fns.and(file.storeId.eq(storeId), file.fileId.in(fileIds)))),
  )
    .select("storeId", "fileId", "status")
    .all();
  const statuses = new Map(main.map((row) => [fileKey(row.storeId, row.fileId), row.status]));
  const orphans = rows.filter((row) => {
    const status = statuses.get(fileKey(row.storeId, row.fileId));
    if (status === undefined) return true;
    return status !== "completed" && now.getTime() - row.updatedAt > ORPHAN_STALE_MS;
  });
  for (const [storeId, fileIds] of groupByStore(orphans)) await dropFiles(runtime, storeId, fileIds);
  const last = rows[rows.length - 1]!;
  await writeMeta(runtime, ORPHAN_CURSOR, rows.length < ORPHAN_PAGE ? "" : JSON.stringify({ storeId: last.storeId, fileId: last.fileId }));
  return orphans.length;
}

async function mainPage(cursor: Cursor, storeId: string | null): Promise<MainFile[]> {
  const rows = await db.orm.public.VectorStoreFile.where({ status: "completed", storeId: storeId || undefined })
    .where((file, { fns }) =>
      fns.and(
        ...(cursor
          ? [fns.or(file.storeId.gt(cursor.storeId), fns.and(file.storeId.eq(cursor.storeId), file.fileId.gt(cursor.fileId)))]
          : []),
      ),
    )
    .orderBy([(file) => file.storeId.asc(), (file) => file.fileId.asc()])
    .limit(FILES_PER_PAGE)
    .select("storeId", "fileId", "indexedAt", "chunkCount")
    .all();
  if (!rows.length) return [];
  const storeIds = [...new Set(rows.map((row) => row.storeId))];
  const stores = await db.orm.public.VectorStore.where((store) => store.id.in(storeIds))
    .select("id", "dimensions")
    .all();
  const dims = new Map(stores.map((store) => [store.id, store.dimensions]));
  return rows.map((row) => ({
    storeId: row.storeId,
    fileId: row.fileId,
    dims: dims.get(row.storeId) ?? 0,
    stamp: row.indexedAt?.getTime() ?? 0,
    chunkCount: row.chunkCount,
  }));
}

async function pageWork(runtime: VectorRuntime, page: MainFile[], progress: BackfillProgress): Promise<Set<string>> {
  const states = await runtime.db.query(KEYED_FILE_STATES_SQL, [page.map((row) => row.storeId), page.map((row) => row.fileId)]);
  const known = new Map(
    states.rows.map((row) => [
      fileKey(String(row.store_id), String(row.file_id)),
      { dims: Number(row.dims), stamp: Number(row.stamp), chunkCount: Number(row.chunk_count) },
    ]),
  );
  const confirm = new Map<string, ConfirmCandidate[]>();
  const mirror = new Set<string>();
  for (const row of page) {
    if (!servableDims(row.dims) || !row.stamp || !row.chunkCount) continue;
    const key = fileKey(row.storeId, row.fileId);
    const state = known.get(key);
    const sameShape = Boolean(state && state.dims === row.dims && state.chunkCount === row.chunkCount);
    if (sameShape && state!.stamp === row.stamp) continue;
    if (sameShape) {
      confirm.set(row.storeId, [...(confirm.get(row.storeId) ?? []), { fileId: row.fileId, stamp: row.stamp, chunkCount: row.chunkCount }]);
    } else {
      mirror.add(key);
    }
  }
  for (const [storeId, candidates] of confirm) {
    const confirmed = await confirmFiles(runtime, storeId, candidates);
    progress.confirmed += confirmed.size;
    for (const candidate of candidates) if (!confirmed.has(candidate.fileId)) mirror.add(fileKey(storeId, candidate.fileId));
  }
  return mirror;
}

type ScanBudget = { deadline: number; chunks: number };

type ScanResult = { cursor: Cursor; wrapped: boolean };

function spent(budget: ScanBudget): boolean {
  return Date.now() >= budget.deadline || budget.chunks >= CHUNKS_PER_TICK;
}

async function scanFiles(
  runtime: VectorRuntime,
  scope: { storeId: string | null; cursor: Cursor },
  budget: ScanBudget,
  progress: BackfillProgress,
): Promise<ScanResult> {
  let cursor = scope.cursor;
  while (!spent(budget)) {
    const page = await mainPage(cursor, scope.storeId);
    if (!page.length) return { cursor: null, wrapped: true };
    const mirror = await pageWork(runtime, page, progress);
    let handled = -1;
    for (let i = 0; i < page.length; i++) {
      const row = page[i]!;
      if (mirror.has(fileKey(row.storeId, row.fileId))) {
        if (spent(budget)) break;
        try {
          budget.chunks += await mirrorFile(runtime, row, row.dims, { stamp: row.stamp, chunkCount: row.chunkCount });
          progress.mirrored += 1;
        } catch (err) {
          if (!(err instanceof VectorAbort)) throw err;
        }
      }
      handled = i;
    }
    if (handled >= 0) cursor = { storeId: page[handled]!.storeId, fileId: page[handled]!.fileId };
    if (handled < page.length - 1) return { cursor, wrapped: false };
    if (page.length < FILES_PER_PAGE) return { cursor: null, wrapped: true };
  }
  return { cursor, wrapped: false };
}

async function reconcileDirtyStores(runtime: VectorRuntime, budget: ScanBudget, progress: BackfillProgress): Promise<void> {
  const dirty = await runtime.db.query(DIRTY_STORES_SQL, [`${DIRTY_PREFIX}%`, DIRTY_STORES_PER_TICK]);
  for (const row of dirty.rows) {
    if (spent(budget)) return;
    const key = String(row.key);
    const result = await scanFiles(runtime, { storeId: key.slice(DIRTY_PREFIX.length), cursor: null }, budget, progress);
    if (result.wrapped) await runtime.db.query(CLEAR_DIRTY_SQL, [key, String(row.value)]);
  }
}

async function indexGap(runtime: VectorRuntime): Promise<number> {
  const confirmed = await runtime.db.query(CONFIRMED_CHUNKS_SQL);
  return (await indexedMainChunks()) - Number(confirmed.rows[0]?.chunks ?? 0);
}

export async function backfillVectors(runtime: VectorRuntime, budget: ScanBudget): Promise<BackfillProgress> {
  const progress: BackfillProgress = { mirrored: 0, confirmed: 0, removed: 0 };
  const result = await scanFiles(
    runtime,
    { storeId: null, cursor: parseCursor(await readMeta(runtime, BACKFILL_CURSOR)) },
    budget,
    progress,
  );
  const work = (Number(await readMeta(runtime, PASS_WORK)) || 0) + progress.mirrored + progress.confirmed;
  await writeMeta(runtime, BACKFILL_CURSOR, result.cursor ? JSON.stringify(result.cursor) : "");
  await writeMeta(runtime, PASS_WORK, result.wrapped ? "0" : String(work));
  if (result.wrapped) {
    await writeMeta(runtime, FULL_PASS_AT, String(Date.now()));
    await writeMeta(runtime, IDLE_GAP, work ? "" : String(await indexGap(runtime)));
  }
  return progress;
}

export async function confirmPending(runtime: VectorRuntime): Promise<number> {
  const pending = await runtime.db.query(UNCONFIRMED_FILES_SQL, [CONFIRM_PAGE]);
  const rows = pending.rows.map((row) => ({ storeId: String(row.store_id), fileId: String(row.file_id) }));
  if (!rows.length) return 0;
  const groups = [...groupByStore(rows)];
  const main = await db.orm.public.VectorStoreFile.where({ status: "completed" })
    .where((file, { fns }) => fns.or(...groups.map(([storeId, fileIds]) => fns.and(file.storeId.eq(storeId), file.fileId.in(fileIds)))))
    .select("storeId", "fileId", "indexedAt", "chunkCount")
    .all();
  const candidates = new Map<string, ConfirmCandidate[]>();
  for (const row of main) {
    const stamp = row.indexedAt?.getTime() ?? 0;
    if (!stamp) continue;
    candidates.set(row.storeId, [...(candidates.get(row.storeId) ?? []), { fileId: row.fileId, stamp, chunkCount: row.chunkCount }]);
  }
  let confirmed = 0;
  for (const [storeId, list] of candidates) confirmed += (await confirmFiles(runtime, storeId, list)).size;
  return confirmed;
}

async function backfillDue(runtime: VectorRuntime, now: Date): Promise<boolean> {
  if (await readMeta(runtime, BACKFILL_CURSOR)) return true;
  const sincePass = now.getTime() - (Number(await readMeta(runtime, FULL_PASS_AT)) || 0);
  if (sincePass >= FULL_PASS_INTERVAL_MS) return true;
  const gap = await indexGap(runtime);
  return gap !== 0 && String(gap) !== (await readMeta(runtime, IDLE_GAP));
}

export async function syncVectorIndex(runtime: VectorRuntime | null, now: Date = new Date()): Promise<number> {
  if (!runtime || runtime.breaker.open) return 0;
  try {
    await ensureSchema(runtime);
    const budget: ScanBudget = { deadline: Date.now() + TICK_BUDGET_MS, chunks: 0 };
    const removed = await sweepOrphans(runtime, now);
    const confirmed = await confirmPending(runtime);
    const repaired: BackfillProgress = { mirrored: 0, confirmed: 0, removed: 0 };
    await reconcileDirtyStores(runtime, budget, repaired);
    const progress = (await backfillDue(runtime, now))
      ? await backfillVectors(runtime, budget)
      : { mirrored: 0, confirmed: 0, removed: 0 };
    const changed =
      removed + confirmed + repaired.mirrored + repaired.confirmed + progress.mirrored + progress.confirmed;
    if (changed) forgetVectorHealth();
    return changed;
  } catch (err) {
    const info = classifyVectorError(err);
    if (info.kind === "other" || info.kind === "schema_missing") throw err;
    logger.warn("rag.vector_sync_unavailable", { code: info.code });
    return 0;
  }
}
