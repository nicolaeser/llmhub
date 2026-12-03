import "server-only";
import db from "@/lib/db/prisma";
import { decodeTerms } from "@/lib/rag/lexical";
import type { VectorRuntime } from "@/lib/rag/vector-db/client";
import { VectorAbort } from "@/lib/rag/vector-db/errors";
import { ensureDims, ensureSchema } from "@/lib/rag/vector-db/schema";
import {
  ADVISORY_LOCK_SQL,
  CONFIRM_FILES_SQL,
  DELETE_FILES_SQL,
  DELETE_LEXICAL_FILES_SQL,
  DELETE_LEXICAL_STORE_SQL,
  DELETE_STORE_FILES_SQL,
  DIRTY_PREFIX,
  deleteFileRowsSql,
  deleteStoreRowsSql,
  FILE_DIMS_SQL,
  INSERT_ROWS,
  insertChunksSql,
  insertLexicalSql,
  LEXICAL_IDS_SQL,
  MARK_DIRTY_SQL,
  servableDims,
  STORE_DIMS_SQL,
  termInts,
  UPSERT_FILE_SQL,
  vectorLiteral,
} from "@/lib/rag/vector-db/sql";
import { decodeVector } from "@/lib/rag/vectors";
import type { MirroredChunk, VectorSession } from "@/types/vector-index";

type FileKey = { storeId: string; fileId: string };

export type MirrorExpectation = { stamp: number; chunkCount: number };

export type ConfirmCandidate = { fileId: string; stamp: number; chunkCount: number };

const READ_PAGE = 200;
const DROP_BATCH = 100;

function lockName(storeId: string, fileId: string): string {
  return `llmhub.vector.file/${storeId}/${fileId}`;
}

async function lockFiles(session: VectorSession, storeId: string, fileIds: string[]): Promise<void> {
  for (const fileId of [...new Set(fileIds)].sort()) {
    await session.query(ADVISORY_LOCK_SQL, [lockName(storeId, fileId)]);
  }
}

async function removeFileRows(session: VectorSession, storeId: string, fileIds: string[]): Promise<void> {
  const tables = await session.query(FILE_DIMS_SQL, [storeId, fileIds]);
  for (const row of tables.rows) {
    const dims = Number(row.dims);
    if (servableDims(dims)) await session.query(deleteFileRowsSql(dims), [storeId, fileIds]);
  }
  await session.query(DELETE_LEXICAL_FILES_SQL, [storeId, fileIds]);
  await session.query(DELETE_FILES_SQL, [storeId, fileIds]);
}

export async function insertChunks(session: VectorSession, key: FileKey, dims: number, chunks: MirroredChunk[]): Promise<void> {
  for (let i = 0; i < chunks.length; i += INSERT_ROWS) {
    const batch = chunks.slice(i, i + INSERT_ROWS);
    await session.query(
      insertChunksSql(dims, batch.length),
      batch.flatMap((chunk) => [chunk.chunkId, key.storeId, key.fileId, chunk.position, vectorLiteral(chunk.embedding)]),
    );
    await session.query(
      insertLexicalSql(batch.length),
      batch.flatMap((chunk) => [
        chunk.chunkId,
        key.storeId,
        key.fileId,
        chunk.length,
        termInts(chunk.hashes),
        Array.from(chunk.freqs),
      ]),
    );
  }
}

export function mirroredChunk(
  row: { id: string; position: number; embedding: Uint8Array; terms: Uint8Array },
  dims: number,
): MirroredChunk | null {
  const embedding = decodeVector(row.embedding);
  if (embedding.length !== dims) return null;
  const bag = decodeTerms(row.terms);
  return { chunkId: row.id, position: row.position, embedding, hashes: bag.hashes, freqs: bag.freqs, length: bag.length };
}

async function readMainPage(key: FileKey, after: { position: number; id: string } | null) {
  return db.orm.public.VectorChunk.where(key)
    .orderBy([(chunk) => chunk.position.asc(), (chunk) => chunk.id.asc()])
    .cursor(after ?? {})
    .limit(READ_PAGE)
    .select("id", "position", "embedding", "terms")
    .all();
}

async function mainFileMatches(key: FileKey, expected: MirrorExpectation, written: number): Promise<boolean> {
  const file = await db.orm.public.VectorStoreFile.where(key).select("status", "indexedAt", "chunkCount").first();
  return Boolean(
    file &&
      file.status === "completed" &&
      (file.indexedAt?.getTime() ?? 0) === expected.stamp &&
      file.chunkCount === written &&
      expected.chunkCount === written,
  );
}

export async function mirrorFile(
  runtime: VectorRuntime,
  file: FileKey,
  dims: number,
  expected: MirrorExpectation | null,
): Promise<number> {
  const key = { storeId: file.storeId, fileId: file.fileId };
  await ensureDims(runtime, dims);
  return runtime.db.transaction(async (session) => {
    await lockFiles(session, key.storeId, [key.fileId]);
    await removeFileRows(session, key.storeId, [key.fileId]);
    let written = 0;
    let totalLength = 0;
    let after: { position: number; id: string } | null = null;
    for (;;) {
      const rows = await readMainPage(key, after);
      const chunks = rows.flatMap((row) => mirroredChunk(row, dims) ?? []);
      await insertChunks(session, key, dims, chunks);
      written += chunks.length;
      for (const chunk of chunks) totalLength += chunk.length;
      if (rows.length < READ_PAGE) break;
      const last = rows[rows.length - 1]!;
      after = { position: last.position, id: last.id };
    }
    if (expected && !(await mainFileMatches(key, expected, written))) throw new VectorAbort("file_changed");
    if (written) {
      await session.query(UPSERT_FILE_SQL, [key.storeId, key.fileId, dims, expected?.stamp ?? 0, written, totalLength]);
    }
    return written;
  });
}

export async function confirmFiles(runtime: VectorRuntime, storeId: string, files: ConfirmCandidate[]): Promise<Set<string>> {
  if (!files.length) return new Set();
  await ensureSchema(runtime);
  const fileIds = files.map((file) => file.fileId);
  return runtime.db.transaction(async (session) => {
    await lockFiles(session, storeId, fileIds);
    const mirrored = await session.query(LEXICAL_IDS_SQL, [storeId, fileIds]);
    const main = await db.orm.public.VectorChunk.where({ storeId })
      .where((chunk) => chunk.fileId.in(fileIds))
      .select("id", "fileId")
      .all();
    const idsOf = (rows: { fileId: string; id: string }[]) => {
      const grouped = new Map<string, Set<string>>();
      for (const row of rows) grouped.set(row.fileId, (grouped.get(row.fileId) ?? new Set()).add(row.id));
      return grouped;
    };
    const vectorIds = idsOf(mirrored.rows.map((row) => ({ fileId: String(row.file_id), id: String(row.chunk_id) })));
    const mainIds = idsOf(main);
    const matching = files.filter((file) => {
      const left = vectorIds.get(file.fileId);
      const right = mainIds.get(file.fileId);
      return (
        Boolean(left && right) &&
        left!.size === file.chunkCount &&
        left!.size === right!.size &&
        [...left!].every((id) => right!.has(id))
      );
    });
    if (!matching.length) return new Set<string>();
    const updated = await session.query(CONFIRM_FILES_SQL, [
      storeId,
      matching.map((file) => file.fileId),
      matching.map((file) => file.stamp),
      matching.map((file) => file.chunkCount),
    ]);
    return new Set(updated.rows.map((row) => String(row.file_id)));
  });
}

export async function dropFiles(runtime: VectorRuntime, storeId: string, fileIds: string[]): Promise<void> {
  if (!fileIds.length) return;
  await ensureSchema(runtime);
  for (let i = 0; i < fileIds.length; i += DROP_BATCH) {
    const batch = fileIds.slice(i, i + DROP_BATCH);
    await runtime.db.transaction(async (session) => {
      await lockFiles(session, storeId, batch);
      await removeFileRows(session, storeId, batch);
    });
  }
}

export async function dropStore(runtime: VectorRuntime, storeId: string): Promise<void> {
  await ensureSchema(runtime);
  await runtime.db.transaction(async (session) => {
    const tables = await session.query(STORE_DIMS_SQL);
    for (const row of tables.rows) {
      const dims = Number(row.dims);
      if (servableDims(dims)) await session.query(deleteStoreRowsSql(dims), [storeId]);
    }
    await session.query(DELETE_LEXICAL_STORE_SQL, [storeId]);
    await session.query(DELETE_STORE_FILES_SQL, [storeId]);
  });
}

export async function markStoreDirty(runtime: VectorRuntime, storeId: string): Promise<void> {
  await runtime.db.query(MARK_DIRTY_SQL, [`${DIRTY_PREFIX}${storeId}`, new Date().toISOString()]);
}
