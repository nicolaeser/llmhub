import type { ScanPlan } from "@/types/vector-index";

export const SCHEMA_VERSION = 1;
export const SCHEMA_LOCK_KEY = "llmhub.vector.schema";
export const MAX_VECTOR_DIMS = 16_000;
export const MAX_HNSW_DIMS = 4_000;
export const EXACT_SCAN_CHUNKS = 10_000;
export const MIN_PGVECTOR_VERSION = [0, 8, 0] as const;
export const INSERT_ROWS = 200;

const MIN_EF_SEARCH = 40;
const MAX_EF_SEARCH = 1_000;
const MIN_SCAN_TUPLES = 20_000;
const MAX_SCAN_TUPLES = 500_000;

export function servableDims(dims: number): boolean {
  return Number.isInteger(dims) && dims >= 1 && dims <= MAX_VECTOR_DIMS;
}

export function hnswIndexable(dims: number): boolean {
  return servableDims(dims) && dims <= MAX_HNSW_DIMS;
}

export function chunkTable(dims: number): string {
  if (!servableDims(dims)) throw new Error("VECTOR_DIMENSIONS_UNSUPPORTED");
  return `kb_chunks_${dims}`;
}

export function vectorLiteral(vector: Float32Array): string {
  let out = "[";
  for (let i = 0; i < vector.length; i++) {
    const value = vector[i]!;
    if (i) out += ",";
    out += Number.isFinite(value) ? String(value) : "0";
  }
  return `${out}]`;
}

export function termInts(hashes: ArrayLike<number>): number[] {
  return Array.from(hashes, (hash) => hash | 0);
}

export function supportedExtension(version: string): boolean {
  const parts = version.split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < MIN_PGVECTOR_VERSION.length; i++) {
    const have = parts[i] ?? 0;
    const need = MIN_PGVECTOR_VERSION[i]!;
    if (have !== need) return have > need;
  }
  return true;
}

export const BASE_SCHEMA: readonly string[] = [
  "CREATE EXTENSION IF NOT EXISTS vector",
  "CREATE TABLE IF NOT EXISTS kb_meta (key text PRIMARY KEY, value text NOT NULL)",
  [
    "CREATE TABLE IF NOT EXISTS kb_files (",
    "store_id text NOT NULL, file_id text NOT NULL, dims integer NOT NULL,",
    "stamp bigint NOT NULL DEFAULT 0, chunk_count integer NOT NULL DEFAULT 0,",
    "total_length bigint NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now(),",
    "PRIMARY KEY (store_id, file_id))",
  ].join(" "),
  "CREATE INDEX IF NOT EXISTS kb_files_dims ON kb_files (dims)",
  "CREATE INDEX IF NOT EXISTS kb_files_unconfirmed ON kb_files (store_id, file_id) WHERE stamp = 0",
  [
    "CREATE TABLE IF NOT EXISTS kb_lexical (",
    "chunk_id text PRIMARY KEY, store_id text NOT NULL, file_id text NOT NULL,",
    "length integer NOT NULL, terms integer[] NOT NULL, freqs integer[] NOT NULL)",
  ].join(" "),
  "CREATE INDEX IF NOT EXISTS kb_lexical_file ON kb_lexical (store_id, file_id)",
  "CREATE INDEX IF NOT EXISTS kb_lexical_terms ON kb_lexical USING gin (terms)",
  "CREATE TABLE IF NOT EXISTS kb_dims (dims integer PRIMARY KEY)",
];

export const SCHEMA_VERSION_SQL =
  "INSERT INTO kb_meta (key, value) VALUES ('schema_version', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value WHERE kb_meta.value::integer < EXCLUDED.value::integer";

export const ADVISORY_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";

export function dimsSchema(dims: number): string[] {
  const table = chunkTable(dims);
  return [
    `CREATE TABLE IF NOT EXISTS ${table} (chunk_id text PRIMARY KEY, store_id text NOT NULL, file_id text NOT NULL, position integer NOT NULL, embedding halfvec(${dims}) NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS ${table}_file ON ${table} (store_id, file_id)`,
    ...(hnswIndexable(dims)
      ? [`CREATE INDEX IF NOT EXISTS ${table}_hnsw ON ${table} USING hnsw (embedding halfvec_cosine_ops)`]
      : []),
    `INSERT INTO kb_dims (dims) VALUES (${dims}) ON CONFLICT DO NOTHING`,
  ];
}

function placeholders(rows: number, columns: number, casts: readonly string[]): string {
  const out: string[] = [];
  for (let row = 0; row < rows; row++) {
    const cells: string[] = [];
    for (let column = 0; column < columns; column++) cells.push(`$${row * columns + column + 1}${casts[column] ?? ""}`);
    out.push(`(${cells.join(", ")})`);
  }
  return out.join(", ");
}

export function insertChunksSql(dims: number, rows: number): string {
  const table = chunkTable(dims);
  const values = placeholders(rows, 5, ["", "", "", "", `::halfvec(${dims})`]);
  return `INSERT INTO ${table} (chunk_id, store_id, file_id, position, embedding) VALUES ${values} ON CONFLICT (chunk_id) DO UPDATE SET store_id = EXCLUDED.store_id, file_id = EXCLUDED.file_id, position = EXCLUDED.position, embedding = EXCLUDED.embedding`;
}

export function insertLexicalSql(rows: number): string {
  const values = placeholders(rows, 6, ["", "", "", "", "::integer[]", "::integer[]"]);
  return `INSERT INTO kb_lexical (chunk_id, store_id, file_id, length, terms, freqs) VALUES ${values} ON CONFLICT (chunk_id) DO UPDATE SET store_id = EXCLUDED.store_id, file_id = EXCLUDED.file_id, length = EXCLUDED.length, terms = EXCLUDED.terms, freqs = EXCLUDED.freqs`;
}

export const UPSERT_FILE_SQL =
  "INSERT INTO kb_files (store_id, file_id, dims, stamp, chunk_count, total_length, updated_at) VALUES ($1, $2, $3, $4, $5, $6, now()) ON CONFLICT (store_id, file_id) DO UPDATE SET dims = EXCLUDED.dims, stamp = EXCLUDED.stamp, chunk_count = EXCLUDED.chunk_count, total_length = EXCLUDED.total_length, updated_at = now()";

export function deleteFileRowsSql(dims: number): string {
  return `DELETE FROM ${chunkTable(dims)} WHERE store_id = $1 AND file_id = ANY($2::text[])`;
}

export const DELETE_LEXICAL_FILES_SQL = "DELETE FROM kb_lexical WHERE store_id = $1 AND file_id = ANY($2::text[])";
export const DELETE_FILES_SQL = "DELETE FROM kb_files WHERE store_id = $1 AND file_id = ANY($2::text[])";
export const DELETE_LEXICAL_STORE_SQL = "DELETE FROM kb_lexical WHERE store_id = $1";
export const DELETE_STORE_FILES_SQL = "DELETE FROM kb_files WHERE store_id = $1";

export function deleteStoreRowsSql(dims: number): string {
  return `DELETE FROM ${chunkTable(dims)} WHERE store_id = $1`;
}

export function planScan(input: { dims: number; storeChunks: number; tableChunks: number; candidates: number }): ScanPlan {
  if (!hnswIndexable(input.dims) || input.storeChunks <= EXACT_SCAN_CHUNKS) return { mode: "exact" };
  const selectivity = Math.min(1, input.storeChunks / Math.max(input.tableChunks, input.storeChunks, 1));
  const efSearch = Math.min(MAX_EF_SEARCH, Math.max(MIN_EF_SEARCH, input.candidates * 2));
  const maxScanTuples = Math.min(MAX_SCAN_TUPLES, Math.max(MIN_SCAN_TUPLES, Math.ceil((efSearch / selectivity) * 4)));
  return { mode: "hnsw", efSearch, maxScanTuples };
}

export function scanSettings(plan: ScanPlan, timeoutMs: number): [string, string][] {
  const settings: [string, string][] = [["statement_timeout", String(timeoutMs)]];
  if (plan.mode === "hnsw") {
    settings.push(
      ["hnsw.ef_search", String(plan.efSearch)],
      ["hnsw.iterative_scan", "relaxed_order"],
      ["hnsw.max_scan_tuples", String(plan.maxScanTuples)],
    );
  }
  return settings;
}

export const SET_CONFIG_SQL = "SELECT set_config($1, $2, true)";

export function nearestSql(dims: number, plan: ScanPlan): string {
  const table = chunkTable(dims);
  const distance = `embedding <=> $2::halfvec(${dims})`;
  const filter = "store_id = $1 AND file_id <> ALL($3::text[])";
  if (plan.mode === "exact") {
    return `WITH scored AS MATERIALIZED (SELECT chunk_id, ${distance} AS distance FROM ${table} WHERE ${filter}) SELECT chunk_id FROM scored ORDER BY distance, chunk_id LIMIT $4`;
  }
  return `WITH hits AS MATERIALIZED (SELECT chunk_id, ${distance} AS distance FROM ${table} WHERE ${filter} ORDER BY ${distance} LIMIT $4) SELECT chunk_id FROM hits ORDER BY distance, chunk_id`;
}

export function similaritySql(dims: number, queries: number): string {
  if (queries < 1) throw new Error("VECTOR_QUERY_EMPTY");
  const table = chunkTable(dims);
  const distances = Array.from({ length: queries }, (_, i) => `embedding <=> $${i + 3}::halfvec(${dims})`);
  return `SELECT chunk_id, file_id, position, LEAST(${distances.join(", ")}) AS distance FROM ${table} WHERE store_id = $1 AND chunk_id = ANY($2::text[])`;
}

export const LEXICAL_SQL = [
  "WITH matched AS MATERIALIZED (",
  "SELECT l.chunk_id, l.length, x.term, x.freq FROM kb_lexical l CROSS JOIN LATERAL unnest(l.terms, l.freqs) AS x(term, freq)",
  "WHERE l.store_id = $1 AND l.terms && $2::integer[] AND l.file_id <> ALL($3::text[]) AND x.term = ANY($2::integer[])),",
  "df AS (SELECT term, count(*)::float8 AS n FROM matched GROUP BY term),",
  "scored AS (SELECT m.chunk_id, sum(",
  "ln(1 + ($4::float8 - df.n + 0.5) / (df.n + 0.5)) * m.freq * ($8::float8 + 1)",
  "/ (m.freq + $8::float8 * (1 - $9::float8 + $9::float8 * (CASE WHEN $5::float8 > 0 THEN m.length / $5::float8 ELSE 1 END)))",
  ") AS score FROM matched m JOIN df ON df.term = m.term GROUP BY m.chunk_id)",
  "(SELECT chunk_id, score FROM scored ORDER BY score DESC, chunk_id LIMIT $6)",
  "UNION (SELECT chunk_id, score FROM scored WHERE chunk_id = ANY($7::text[]))",
].join(" ");

export const FILE_STATES_SQL =
  "SELECT file_id, dims, stamp, chunk_count, total_length FROM kb_files WHERE store_id = $1";

export const KEYED_FILE_STATES_SQL =
  "SELECT f.store_id, f.file_id, f.dims, f.stamp, f.chunk_count, f.total_length, f.updated_at FROM kb_files f JOIN unnest($1::text[], $2::text[]) AS k(store_id, file_id) ON f.store_id = k.store_id AND f.file_id = k.file_id";

export const TABLE_CHUNKS_SQL = "SELECT coalesce(sum(chunk_count), 0)::bigint AS chunks FROM kb_files WHERE dims = $1";

export const LEXICAL_IDS_SQL =
  "SELECT file_id, chunk_id FROM kb_lexical WHERE store_id = $1 AND file_id = ANY($2::text[])";

export const CONFIRM_FILES_SQL =
  "UPDATE kb_files f SET stamp = k.stamp, updated_at = now() FROM unnest($2::text[], $3::bigint[], $4::integer[]) AS k(file_id, stamp, chunk_count) WHERE f.store_id = $1 AND f.file_id = k.file_id AND f.chunk_count = k.chunk_count RETURNING f.file_id";

export const FILE_DIMS_SQL = "SELECT DISTINCT dims FROM kb_files WHERE store_id = $1 AND file_id = ANY($2::text[])";
export const STORE_DIMS_SQL = "SELECT dims FROM kb_dims ORDER BY dims";
export const EXTENSION_VERSION_SQL = "SELECT extversion FROM pg_extension WHERE extname = 'vector'";
export const CONFIRMED_CHUNKS_SQL = "SELECT coalesce(sum(chunk_count), 0)::bigint AS chunks FROM kb_files WHERE stamp > 0";
export const META_READ_SQL = "SELECT value FROM kb_meta WHERE key = $1";
export const META_WRITE_SQL =
  "INSERT INTO kb_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value";

export const ORPHAN_PAGE_SQL =
  "SELECT store_id, file_id, stamp, updated_at FROM kb_files WHERE (store_id, file_id) > ($1, $2) ORDER BY store_id, file_id LIMIT $3";

export const UNCONFIRMED_FILES_SQL = "SELECT store_id, file_id FROM kb_files WHERE stamp = 0 ORDER BY updated_at LIMIT $1";

export const DIRTY_PREFIX = "dirty_store:";
export const MARK_DIRTY_SQL =
  "INSERT INTO kb_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value";
export const DIRTY_STORES_SQL = "SELECT key, value FROM kb_meta WHERE key LIKE $1 ORDER BY value LIMIT $2";
export const CLEAR_DIRTY_SQL = "DELETE FROM kb_meta WHERE key = $1 AND value = $2";
