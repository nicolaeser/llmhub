import "server-only";

import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { requireKnowledge } from "@/lib/rag/access";
import { syncVectorIndex as runVectorSync } from "@/lib/rag/vector-db/backfill";
import { vectorRuntime } from "@/lib/rag/vector-db/client";
import { classifyVectorError } from "@/lib/rag/vector-db/errors";
import { cachedVectorHealth } from "@/lib/rag/vector-db/health";
import { searchStoreVectors } from "@/lib/rag/vector-db/search";
import { servableDims } from "@/lib/rag/vector-db/sql";
import { dropFiles, dropStore, mirrorFile } from "@/lib/rag/vector-db/writer";
import type { VectorHealth } from "@/types/knowledge";
import type { TextChunk } from "@/types/rag";
import type { RankedChunk, VectorStoreQuery } from "@/types/vector-index";

type FileKey = { storeId: string; fileId: string };

function usableRuntime() {
  const runtime = vectorRuntime();
  return runtime && !runtime.breaker.open ? runtime : null;
}

export async function vectorHealth(): Promise<VectorHealth> {
  return cachedVectorHealth(vectorRuntime());
}

export async function loadVectorStatus(): Promise<VectorHealth> {
  await requireKnowledge("read");
  return vectorHealth();
}

export async function indexFileVectors(key: FileKey, chunks: TextChunk[], vectors: Float32Array[]): Promise<void> {
  const dims = vectors[0]?.length ?? 0;
  if (!chunks.length || !servableDims(dims)) return;
  const runtime = usableRuntime();
  if (!runtime) return;
  await mirrorFile(runtime, key, dims, null);
}

export async function dropFileVectors(storeId: string, fileIds: string[]): Promise<void> {
  const runtime = usableRuntime();
  if (!runtime || !fileIds.length) return;
  await dropFiles(runtime, storeId, fileIds);
}

export async function dropStoreVectors(storeId: string): Promise<void> {
  const runtime = usableRuntime();
  if (!runtime) return;
  await dropStore(runtime, storeId);
}

export async function searchVectorIndex(query: VectorStoreQuery): Promise<RankedChunk[] | null> {
  const runtime = usableRuntime();
  if (!runtime) return null;
  try {
    return await searchStoreVectors(runtime, query);
  } catch (err) {
    logger.warn("rag.vector_search_fallback", {
      storeId: query.store.id,
      code: classifyVectorError(err).code,
      ...errorFields(err),
    });
    return null;
  }
}

export async function syncVectorIndex(now: Date = new Date()): Promise<number> {
  return runVectorSync(vectorRuntime(), now);
}
