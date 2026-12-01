import "server-only";
import { BM25_B, BM25_K1 } from "@/lib/rag/lexical";
import { blendScore, lexicalEnabled } from "@/lib/rag/rank";
import type { VectorRuntime } from "@/lib/rag/vector-db/client";
import { ensureDims } from "@/lib/rag/vector-db/schema";
import {
  FILE_STATES_SQL,
  LEXICAL_SQL,
  nearestSql,
  planScan,
  scanSettings,
  servableDims,
  SET_CONFIG_SQL,
  similaritySql,
  TABLE_CHUNKS_SQL,
  termInts,
  vectorLiteral,
} from "@/lib/rag/vector-db/sql";
import { confirmFiles, markStoreDirty } from "@/lib/rag/vector-db/writer";
import type {
  AllowedFile,
  ChunkSimilarity,
  RankedChunk,
  VectorFileState,
  VectorStoreQuery,
} from "@/types/vector-index";

const SEARCH_TIMEOUT_MS = 3_000;
const TABLE_CHUNKS_TTL_MS = 60_000;
const CONFIRM_LIMIT = 200;

export type StoreReadiness =
  | { ready: true; excluded: string[]; docs: number; totalLength: number }
  | { ready: false; confirm: AllowedFile[] };

export function fileStates(rows: Record<string, unknown>[]): Map<string, VectorFileState> {
  return new Map(
    rows.map((row) => [
      String(row.file_id),
      {
        fileId: String(row.file_id),
        dims: Number(row.dims),
        stamp: Number(row.stamp),
        chunkCount: Number(row.chunk_count),
        totalLength: Number(row.total_length),
      },
    ]),
  );
}

export function storeReadiness(dims: number, files: AllowedFile[], states: Map<string, VectorFileState>): StoreReadiness {
  const allowed = new Set<string>();
  const confirm: AllowedFile[] = [];
  let stale = false;
  let docs = 0;
  let totalLength = 0;
  for (const file of files) {
    allowed.add(file.fileId);
    const state = states.get(file.fileId);
    if (!state || state.dims !== dims || state.chunkCount !== file.chunkCount || !file.stamp) {
      stale = true;
      continue;
    }
    if (state.stamp !== file.stamp) confirm.push(file);
    docs += state.chunkCount;
    totalLength += state.totalLength;
  }
  if (stale || confirm.length) return { ready: false, confirm: stale ? [] : confirm };
  const excluded = [...states.keys()].filter((fileId) => !allowed.has(fileId));
  return { ready: true, excluded, docs, totalLength };
}

async function tableChunks(runtime: VectorRuntime, dims: number): Promise<number> {
  const cached = runtime.tableChunks.get(dims);
  if (cached && Date.now() - cached.at < TABLE_CHUNKS_TTL_MS) return cached.chunks;
  const result = await runtime.db.query(TABLE_CHUNKS_SQL, [dims]);
  const chunks = Number(result.rows[0]?.chunks ?? 0);
  runtime.tableChunks.set(dims, { chunks, at: Date.now() });
  return chunks;
}

async function readiness(runtime: VectorRuntime, query: VectorStoreQuery): Promise<StoreReadiness> {
  const { store, files } = query;
  const states = fileStates((await runtime.db.query(FILE_STATES_SQL, [store.id])).rows);
  const first = storeReadiness(store.dimensions, files, states);
  if (first.ready || !first.confirm.length || first.confirm.length > CONFIRM_LIMIT) return first;
  const confirmed = await confirmFiles(
    runtime,
    store.id,
    first.confirm.map((file) => ({ fileId: file.fileId, stamp: file.stamp, chunkCount: file.chunkCount })),
  );
  if (confirmed.size !== first.confirm.length) return { ready: false, confirm: [] };
  for (const fileId of confirmed) {
    const state = states.get(fileId);
    const file = first.confirm.find((item) => item.fileId === fileId);
    if (state && file) states.set(fileId, { ...state, stamp: file.stamp });
  }
  return storeReadiness(store.dimensions, files, states);
}

export function rankCandidates(input: {
  query: VectorStoreQuery;
  similarities: ChunkSimilarity[];
  lexical: Map<string, number>;
}): RankedChunk[] {
  const { query, similarities, lexical } = input;
  const files = new Map(query.files.map((file) => [file.fileId, file]));
  let maxText = 0;
  for (const score of lexical.values()) if (score > maxText) maxText = score;
  const useText = lexicalEnabled(query.ranking, query.terms) && maxText > 0;
  const out: RankedChunk[] = [];
  for (const hit of similarities) {
    const file = files.get(hit.fileId);
    if (!file) continue;
    const cosine = Number.isFinite(hit.cosine) ? Math.max(0, hit.cosine) : 0;
    const text = useText ? (lexical.get(hit.chunkId) ?? 0) / maxText : 0;
    const score = blendScore(cosine, text, useText, query.ranking);
    if (!(score > 0)) continue;
    out.push({
      storeId: query.store.id,
      fileId: file.fileId,
      filename: file.filename,
      attributes: file.attributes,
      chunkId: hit.chunkId,
      position: hit.position,
      score,
    });
  }
  return out;
}

export async function searchStoreVectors(runtime: VectorRuntime, query: VectorStoreQuery): Promise<RankedChunk[] | null> {
  const { store, files, vectors, terms, ranking, candidates } = query;
  const dims = store.dimensions;
  if (!servableDims(dims) || !files.length || !vectors.length) return null;
  if (vectors.some((vector) => vector.length !== dims)) return null;
  await ensureDims(runtime, dims);
  const ready = await readiness(runtime, query);
  if (!ready.ready) {
    await markStoreDirty(runtime, store.id);
    return null;
  }
  const plan = planScan({ dims, storeChunks: ready.docs, tableChunks: await tableChunks(runtime, dims), candidates });
  const literals = vectors.map(vectorLiteral);
  const lexicalOn = lexicalEnabled(ranking, terms);
  const avgLength = ready.docs ? ready.totalLength / ready.docs : 0;
  return runtime.db.transaction(async (session) => {
    for (const [name, value] of scanSettings(plan, SEARCH_TIMEOUT_MS)) await session.query(SET_CONFIG_SQL, [name, value]);
    const ids = new Set<string>();
    for (const literal of literals) {
      const nearest = await session.query(nearestSql(dims, plan), [store.id, literal, ready.excluded, candidates]);
      for (const row of nearest.rows) ids.add(String(row.chunk_id));
    }
    const lexical = new Map<string, number>();
    if (lexicalOn) {
      const scored = await session.query(LEXICAL_SQL, [
        store.id,
        termInts(terms),
        ready.excluded,
        ready.docs,
        avgLength,
        candidates,
        [...ids],
        BM25_K1,
        BM25_B,
      ]);
      for (const row of scored.rows) {
        const id = String(row.chunk_id);
        lexical.set(id, Number(row.score));
        ids.add(id);
      }
    }
    if (!ids.size) return [];
    const similar = await session.query(similaritySql(dims, literals.length), [store.id, [...ids], ...literals]);
    const similarities: ChunkSimilarity[] = similar.rows.map((row) => ({
      chunkId: String(row.chunk_id),
      fileId: String(row.file_id),
      position: Number(row.position),
      cosine: 1 - Number(row.distance),
    }));
    return rankCandidates({ query, similarities, lexical });
  });
}
