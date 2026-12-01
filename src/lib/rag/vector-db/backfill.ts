import "server-only";
import prisma from "@/lib/db/prisma";
import { logger } from "@/lib/logging/logger";
import type { VectorRuntime } from "@/lib/rag/vector-db/client";
import { classifyVectorError, VectorAbort } from "@/lib/rag/vector-db/errors";
import { forgetVectorHealth, indexedMainChunks } from "@/lib/rag/vector-db/health";
import { ensureSchema } from "@/lib/rag/vector-db/schema";
import {
  CONFIRMED_CHUNKS_SQL,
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
const MISMATCH_PASS_INTERVAL_MS = 5 * 60_000;
const CONFIRM_PAGE = 200;
const BACKFILL_CURSOR = "backfill_cursor";
const ORPHAN_CURSOR = "orphan_cursor";
const FULL_PASS_AT = "backfill_full_pass_at";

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
  const main = await prisma.vectorStoreFile.findMany({
    where: { OR: [...groupByStore(rows)].map(([storeId, fileIds]) => ({ storeId, fileId: { in: fileIds } })) },
    select: { storeId: true, fileId: true, status: true },
  });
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

async function mainPage(cursor: Cursor): Promise<MainFile[]> {
  const rows = await prisma.vectorStoreFile.findMany({
    where: {
      status: "completed",
      ...(cursor
        ? { OR: [{ storeId: { gt: cursor.storeId } }, { storeId: cursor.storeId, fileId: { gt: cursor.fileId } }] }
        : {}),
    },
    orderBy: [{ storeId: "asc" }, { fileId: "asc" }],
    take: FILES_PER_PAGE,
    select: { storeId: true, fileId: true, indexedAt: true, chunkCount: true },
  });
  if (!rows.length) return [];
  const stores = await prisma.vectorStore.findMany({
    where: { id: { in: [...new Set(rows.map((row) => row.storeId))] } },
    select: { id: true, dimensions: true },
  });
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

export async function backfillVectors(runtime: VectorRuntime, deadline: number): Promise<BackfillProgress> {
  const progress: BackfillProgress = { mirrored: 0, confirmed: 0, removed: 0 };
  let cursor = parseCursor(await readMeta(runtime, BACKFILL_CURSOR));
  let chunks = 0;
  let wrapped = false;
  while (!wrapped && Date.now() < deadline && chunks < CHUNKS_PER_TICK) {
    const page = await mainPage(cursor);
    if (!page.length) {
      cursor = null;
      wrapped = true;
      break;
    }
    const mirror = await pageWork(runtime, page, progress);
    let handled = -1;
    for (let i = 0; i < page.length; i++) {
      const row = page[i]!;
      if (mirror.has(fileKey(row.storeId, row.fileId))) {
        if (Date.now() >= deadline || chunks >= CHUNKS_PER_TICK) break;
        try {
          chunks += await mirrorFile(runtime, row, row.dims, { stamp: row.stamp, chunkCount: row.chunkCount });
          progress.mirrored += 1;
        } catch (err) {
          if (!(err instanceof VectorAbort)) throw err;
        }
      }
      handled = i;
    }
    if (handled >= 0) cursor = { storeId: page[handled]!.storeId, fileId: page[handled]!.fileId };
    if (handled === page.length - 1 && page.length < FILES_PER_PAGE) {
      cursor = null;
      wrapped = true;
    }
    if (handled < page.length - 1) break;
  }
  await writeMeta(runtime, BACKFILL_CURSOR, cursor ? JSON.stringify(cursor) : "");
  if (wrapped) await writeMeta(runtime, FULL_PASS_AT, String(Date.now()));
  return progress;
}

export async function confirmPending(runtime: VectorRuntime): Promise<number> {
  const pending = await runtime.db.query(UNCONFIRMED_FILES_SQL, [CONFIRM_PAGE]);
  const rows = pending.rows.map((row) => ({ storeId: String(row.store_id), fileId: String(row.file_id) }));
  if (!rows.length) return 0;
  const main = await prisma.vectorStoreFile.findMany({
    where: {
      status: "completed",
      OR: [...groupByStore(rows)].map(([storeId, fileIds]) => ({ storeId, fileId: { in: fileIds } })),
    },
    select: { storeId: true, fileId: true, indexedAt: true, chunkCount: true },
  });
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
  const sincePass = now.getTime() - (Number(await readMeta(runtime, FULL_PASS_AT)) || 0);
  if (sincePass >= FULL_PASS_INTERVAL_MS) return true;
  if (sincePass < MISMATCH_PASS_INTERVAL_MS) return false;
  const confirmed = await runtime.db.query(CONFIRMED_CHUNKS_SQL);
  return (await indexedMainChunks()) !== Number(confirmed.rows[0]?.chunks ?? 0);
}

export async function syncVectorIndex(runtime: VectorRuntime | null, now: Date = new Date()): Promise<number> {
  if (!runtime || runtime.breaker.open) return 0;
  try {
    await ensureSchema(runtime);
    const deadline = Date.now() + TICK_BUDGET_MS;
    const removed = await sweepOrphans(runtime, now);
    const confirmed = await confirmPending(runtime);
    const progress = (await backfillDue(runtime, now))
      ? await backfillVectors(runtime, deadline)
      : { mirrored: 0, confirmed: 0, removed: 0 };
    const changed = removed + confirmed + progress.mirrored + progress.confirmed;
    if (changed) forgetVectorHealth();
    return changed;
  } catch (err) {
    const info = classifyVectorError(err);
    if (info.kind === "other" || info.kind === "schema_missing") throw err;
    logger.warn("rag.vector_sync_unavailable", { code: info.code });
    return 0;
  }
}
