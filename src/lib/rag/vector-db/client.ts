import "server-only";
import { Pool } from "pg";
import { env } from "@/lib/env";
import { logger } from "@/lib/logging/logger";
import { CircuitBreaker } from "@/lib/rag/vector-db/breaker";
import { classifyVectorError, VectorAbort, VectorUnavailable, type VectorErrorInfo } from "@/lib/rag/vector-db/errors";
import type { VectorDb, VectorQueryResult, VectorSession } from "@/types/vector-index";

const STATE_KEY = Symbol.for("llmhub.rag.vector-db");
const POOL_MAX = 4;
const CONNECT_TIMEOUT_MS = 2_000;
const IDLE_TIMEOUT_MS = 30_000;
const QUERY_TIMEOUT_MS = 60_000;
const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 30_000;

type ClientLike = {
  query: (text: string, params?: unknown[]) => Promise<VectorQueryResult>;
  release: (err?: Error | boolean) => void;
};

export type PoolLike = {
  query: (text: string, params?: unknown[]) => Promise<VectorQueryResult>;
  connect: () => Promise<ClientLike>;
};

export type SchemaMemo = { base: Promise<string> | null; dims: Map<number, Promise<void>> };

export type VectorRuntime = {
  db: VectorDb;
  breaker: CircuitBreaker;
  memo: SchemaMemo;
  tableChunks: Map<number, { chunks: number; at: number }>;
  last: VectorErrorInfo | null;
};

type RuntimeState = { url: string; runtime: VectorRuntime } | null;

export function resetSchemaMemo(memo: SchemaMemo): void {
  memo.base = null;
  memo.dims.clear();
}

export function createVectorRuntime(pool: PoolLike, breaker?: CircuitBreaker): VectorRuntime {
  const guard = breaker ?? new CircuitBreaker({ threshold: BREAKER_THRESHOLD, cooldownMs: BREAKER_COOLDOWN_MS });
  const memo: SchemaMemo = { base: null, dims: new Map() };
  const runtime: Omit<VectorRuntime, "db"> = { breaker: guard, memo, tableChunks: new Map(), last: null };

  async function guarded<T>(run: () => Promise<T>): Promise<T> {
    if (!guard.allow()) throw new VectorUnavailable("circuit_open");
    try {
      const out = await run();
      guard.success();
      runtime.last = null;
      return out;
    } catch (err) {
      if (err instanceof VectorAbort) {
        guard.success();
        throw err;
      }
      if (err instanceof VectorUnavailable && err.reason === "circuit_open") throw err;
      const info = classifyVectorError(err);
      runtime.last = info;
      if (info.kind === "schema_missing") resetSchemaMemo(memo);
      guard.failure(info.kind === "unreachable");
      throw err;
    }
  }

  const db: VectorDb = {
    query: (text, params) => guarded(() => pool.query(text, params)),
    transaction: (work) =>
      guarded(async () => {
        const client = await pool.connect();
        const session: VectorSession = { query: (text, params) => client.query(text, params) };
        try {
          await client.query("BEGIN");
          const out = await work(session);
          await client.query("COMMIT");
          client.release();
          return out;
        } catch (err) {
          await client.query("ROLLBACK").catch(() => undefined);
          client.release(true);
          throw err;
        }
      }),
  };
  return Object.assign(runtime, { db });
}

function state(): { current: RuntimeState } {
  const g = globalThis as unknown as Record<symbol, { current: RuntimeState }>;
  g[STATE_KEY] ??= { current: null };
  return g[STATE_KEY];
}

function openPool(url: string): Pool {
  const pool = new Pool({
    connectionString: url,
    max: POOL_MAX,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    idleTimeoutMillis: IDLE_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    application_name: "llmhub-vector",
    allowExitOnIdle: true,
  });
  pool.on("error", (err) => logger.warn("rag.vector_pool_error", { code: classifyVectorError(err).code }));
  return pool;
}

export function vectorDatabaseConfigured(): boolean {
  return Boolean(env.VECTOR_DATABASE_URL);
}

export function vectorRuntime(): VectorRuntime | null {
  const url = env.VECTOR_DATABASE_URL;
  if (!url) return null;
  const holder = state();
  if (holder.current?.url === url) return holder.current.runtime;
  const runtime = createVectorRuntime(openPool(url) as unknown as PoolLike);
  holder.current = { url, runtime };
  return runtime;
}
