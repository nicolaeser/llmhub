import "server-only";

import db from "@/lib/db/prisma";
import type { VectorRuntime } from "@/lib/rag/vector-db/client";
import { classifyVectorError, VectorUnavailable } from "@/lib/rag/vector-db/errors";
import { ensureSchema } from "@/lib/rag/vector-db/schema";
import { CONFIRMED_CHUNKS_SQL, MAX_VECTOR_DIMS } from "@/lib/rag/vector-db/sql";
import type { VectorHealth } from "@/types/knowledge";

const HEALTH_TTL_MS = 15_000;
const STATE_KEY = Symbol.for("llmhub.rag.vector-health");

type HealthCache = { value: VectorHealth | null; at: number; pending: Promise<VectorHealth> | null };

export async function indexedMainChunks(): Promise<number> {
  const total = await db.orm.public.VectorStoreFile.where({ status: "completed" })
    .where((file) => file.store.some((store, { fns }) => fns.and(store.dimensions.gte(1), store.dimensions.lte(MAX_VECTOR_DIMS))))
    .aggregate((aggregate) => ({ chunkCount: aggregate.sum("chunkCount") }));
  return total.chunkCount ?? 0;
}

function failedHealth(runtime: VectorRuntime, err: unknown, checkedAt: string): VectorHealth {
  const circuitOpen = err instanceof VectorUnavailable && err.reason === "circuit_open";
  const info = circuitOpen && runtime.last ? runtime.last : classifyVectorError(err);
  return {
    state: info.kind === "extension_missing" ? "extension_missing" : "unreachable",
    backend: "memory",
    detail: info.code,
    pendingChunks: 0,
    checkedAt,
  };
}

export async function probeVectorHealth(
  runtime: VectorRuntime | null,
  mainChunks: () => Promise<number>,
  now: Date = new Date(),
): Promise<VectorHealth> {
  const checkedAt = now.toISOString();
  if (!runtime) return { state: "unconfigured", backend: "memory", detail: "", pendingChunks: 0, checkedAt };
  try {
    const version = await ensureSchema(runtime);
    const confirmed = await runtime.db.query(CONFIRMED_CHUNKS_SQL);
    const expected = await mainChunks().catch(() => 0);
    const pendingChunks = Math.max(0, expected - Number(confirmed.rows[0]?.chunks ?? 0));
    return {
      state: pendingChunks > 0 ? "backfilling" : "ready",
      backend: "pgvector",
      detail: `pgvector ${version}`,
      pendingChunks,
      checkedAt,
    };
  } catch (err) {
    return failedHealth(runtime, err, checkedAt);
  }
}

function cache(): HealthCache {
  const g = globalThis as unknown as Record<symbol, HealthCache>;
  g[STATE_KEY] ??= { value: null, at: 0, pending: null };
  return g[STATE_KEY];
}

export function forgetVectorHealth(): void {
  const holder = cache();
  holder.value = null;
  holder.at = 0;
}

export async function cachedVectorHealth(runtime: VectorRuntime | null): Promise<VectorHealth> {
  const holder = cache();
  if (holder.value && Date.now() - holder.at < HEALTH_TTL_MS) return holder.value;
  holder.pending ??= probeVectorHealth(runtime, indexedMainChunks)
    .then((value) => {
      holder.value = value;
      holder.at = Date.now();
      return value;
    })
    .finally(() => {
      holder.pending = null;
    });
  return holder.pending;
}
