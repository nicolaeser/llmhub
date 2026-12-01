import "server-only";
import { resetSchemaMemo, type VectorRuntime } from "@/lib/rag/vector-db/client";
import { VectorUnavailable } from "@/lib/rag/vector-db/errors";
import {
  ADVISORY_LOCK_SQL,
  BASE_SCHEMA,
  dimsSchema,
  EXTENSION_VERSION_SQL,
  SCHEMA_LOCK_KEY,
  SCHEMA_VERSION,
  SCHEMA_VERSION_SQL,
  supportedExtension,
} from "@/lib/rag/vector-db/sql";

async function bootstrapBase(runtime: VectorRuntime): Promise<string> {
  return runtime.db.transaction(async (session) => {
    await session.query(ADVISORY_LOCK_SQL, [SCHEMA_LOCK_KEY]);
    await session.query(BASE_SCHEMA[0]!);
    const installed = await session.query(EXTENSION_VERSION_SQL);
    const version = String(installed.rows[0]?.extversion ?? "");
    if (!supportedExtension(version)) throw new VectorUnavailable("extension_outdated", `PGVECTOR_${version || "MISSING"}`);
    for (const statement of BASE_SCHEMA.slice(1)) await session.query(statement);
    await session.query(SCHEMA_VERSION_SQL, [String(SCHEMA_VERSION)]);
    return version;
  });
}

export function ensureSchema(runtime: VectorRuntime): Promise<string> {
  if (!runtime.memo.base) {
    const pending = bootstrapBase(runtime);
    runtime.memo.base = pending;
    pending.catch(() => {
      if (runtime.memo.base === pending) resetSchemaMemo(runtime.memo);
    });
  }
  return runtime.memo.base;
}

async function bootstrapDims(runtime: VectorRuntime, dims: number): Promise<void> {
  await runtime.db.transaction(async (session) => {
    await session.query(ADVISORY_LOCK_SQL, [SCHEMA_LOCK_KEY]);
    for (const statement of dimsSchema(dims)) await session.query(statement);
  });
}

export async function ensureDims(runtime: VectorRuntime, dims: number): Promise<void> {
  await ensureSchema(runtime);
  let pending = runtime.memo.dims.get(dims);
  if (!pending) {
    pending = bootstrapDims(runtime, dims);
    runtime.memo.dims.set(dims, pending);
    const created = pending;
    created.catch(() => {
      if (runtime.memo.dims.get(dims) === created) runtime.memo.dims.delete(dims);
    });
  }
  await pending;
}
