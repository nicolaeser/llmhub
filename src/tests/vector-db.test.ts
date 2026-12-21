import assert from "node:assert/strict";
import { test } from "bun:test";
import { blendScore, lexicalEnabled, rankingOptions } from "@/lib/rag/rank";
import { CircuitBreaker } from "@/lib/rag/vector-db/breaker";
import { createVectorRuntime, type PoolLike } from "@/lib/rag/vector-db/client";
import { classifyVectorError, VectorUnavailable } from "@/lib/rag/vector-db/errors";
import { probeVectorHealth } from "@/lib/rag/vector-db/health";
import { rankCandidates, storeReadiness } from "@/lib/rag/vector-db/search";
import {
  chunkTable,
  dimsSchema,
  EXACT_SCAN_CHUNKS,
  hnswIndexable,
  insertChunksSql,
  insertLexicalSql,
  nearestSql,
  planScan,
  scanSettings,
  servableDims,
  similaritySql,
  supportedExtension,
  termInts,
  vectorLiteral,
} from "@/lib/rag/vector-db/sql";
import { searchVectorIndex, vectorHealth } from "@/lib/rag/vector-index";
import type { AllowedFile, VectorFileState, VectorQueryResult, VectorStoreQuery } from "@/types/vector-index";

type Reply = (text: string, params: unknown[] | undefined) => VectorQueryResult | Error;

function fakePool(reply: Reply, connectError?: Error): PoolLike & { log: string[] } {
  const log: string[] = [];
  const query = async (text: string, params?: unknown[]) => {
    log.push(text);
    const out = reply(text, params);
    if (out instanceof Error) throw out;
    return out;
  };
  return {
    log,
    query,
    connect: async () => {
      if (connectError) throw connectError;
      return { query, release: () => undefined };
    },
  };
}

function rows(...items: Record<string, unknown>[]): VectorQueryResult {
  return { rows: items, rowCount: items.length };
}

function sqlError(code: string, message = "failed"): Error {
  return Object.assign(new Error(message), { code });
}

const EMPTY = rows();

test("dimension routing accepts only whole dimensions up to the halfvec limit and indexes up to 4000", () => {
  for (const dims of [0, -1, 1.5, 16_001, Number.NaN]) {
    assert.equal(servableDims(dims), false, String(dims));
    assert.throws(() => chunkTable(dims), /VECTOR_DIMENSIONS_UNSUPPORTED/);
  }
  assert.equal(chunkTable(1536), "kb_chunks_1536");
  assert.equal(hnswIndexable(4000), true);
  assert.equal(hnswIndexable(4001), false);
  assert.equal(servableDims(16_000), true);
  const small = dimsSchema(768).join("\n");
  assert.match(small, /CREATE TABLE IF NOT EXISTS kb_chunks_768 \(.*embedding halfvec\(768\) NOT NULL\)/);
  assert.match(small, /USING hnsw \(embedding halfvec_cosine_ops\)/);
  const large = dimsSchema(8192).join("\n");
  assert.match(large, /halfvec\(8192\)/);
  assert.doesNotMatch(large, /hnsw/);
  for (const statement of [...small.split("\n"), ...large.split("\n")]) assert.match(statement, /IF NOT EXISTS|ON CONFLICT DO NOTHING/);
});

test("insert builders number every placeholder and cast embeddings and term arrays", () => {
  const sql = insertChunksSql(3, 2);
  assert.match(sql, /VALUES \(\$1, \$2, \$3, \$4, \$5::halfvec\(3\)\), \(\$6, \$7, \$8, \$9, \$10::halfvec\(3\)\) ON CONFLICT/);
  const lexical = insertLexicalSql(2);
  assert.match(lexical, /\(\$7, \$8, \$9, \$10, \$11::integer\[\], \$12::integer\[\]\)/);
  assert.equal(vectorLiteral(Float32Array.from([0.5, Number.NaN, -1])), "[0.5,0,-1]");
  assert.deepEqual(termInts(Uint32Array.from([1, 0xffffffff, 0x80000000])), [1, -1, -2147483648]);
});

test("pgvector versions below 0.8 are refused", () => {
  assert.equal(supportedExtension("0.8.0"), true);
  assert.equal(supportedExtension("0.8.7"), true);
  assert.equal(supportedExtension("1.0"), true);
  assert.equal(supportedExtension("0.7.4"), false);
  assert.equal(supportedExtension(""), false);
});

test("small or unindexable stores scan exactly and large ones widen the HNSW search by selectivity", () => {
  assert.deepEqual(planScan({ dims: 1536, storeChunks: EXACT_SCAN_CHUNKS, tableChunks: 1e6, candidates: 100 }), { mode: "exact" });
  assert.deepEqual(planScan({ dims: 8192, storeChunks: 1e6, tableChunks: 1e6, candidates: 100 }), { mode: "exact" });
  const whole = planScan({ dims: 1536, storeChunks: 50_000, tableChunks: 50_000, candidates: 100 });
  assert.deepEqual(whole, { mode: "hnsw", efSearch: 200, maxScanTuples: 20_000 });
  const slice = planScan({ dims: 1536, storeChunks: 20_000, tableChunks: 2_000_000, candidates: 100 });
  assert.deepEqual(slice, { mode: "hnsw", efSearch: 200, maxScanTuples: 80_000 });
  assert.deepEqual(planScan({ dims: 1536, storeChunks: 20_000, tableChunks: 100_000_000, candidates: 600 }), {
    mode: "hnsw",
    efSearch: 1000,
    maxScanTuples: 500_000,
  });
  assert.deepEqual(scanSettings(whole, 3000), [
    ["statement_timeout", "3000"],
    ["hnsw.ef_search", "200"],
    ["hnsw.iterative_scan", "relaxed_order"],
    ["hnsw.max_scan_tuples", "20000"],
  ]);
  assert.deepEqual(scanSettings({ mode: "exact" }, 3000), [["statement_timeout", "3000"]]);
  assert.match(
    nearestSql(768, { mode: "exact" }),
    /AS MATERIALIZED \(SELECT chunk_id, embedding <=> \$2::halfvec\(768\) AS distance FROM kb_chunks_768 WHERE store_id = \$1 AND file_id <> ALL\(\$3::text\[\]\)\) SELECT chunk_id FROM scored ORDER BY distance, chunk_id LIMIT \$4/,
  );
  assert.match(nearestSql(768, whole), /ORDER BY embedding <=> \$2::halfvec\(768\) LIMIT \$4\) SELECT chunk_id FROM hits ORDER BY distance/);
  assert.match(similaritySql(768, 2), /LEAST\(embedding <=> \$3::halfvec\(768\), embedding <=> \$4::halfvec\(768\)\)/);
});

test("the breaker opens after repeated failures, at once on fatal ones, and lets one probe through after the cooldown", () => {
  let now = 0;
  const breaker = new CircuitBreaker({ threshold: 3, cooldownMs: 1000, now: () => now });
  breaker.failure(false);
  breaker.failure(false);
  assert.equal(breaker.allow(), true);
  breaker.failure(false);
  assert.equal(breaker.open, true);
  assert.equal(breaker.allow(), false);
  now = 1000;
  assert.equal(breaker.allow(), true);
  assert.equal(breaker.allow(), false);
  breaker.failure(false);
  assert.equal(breaker.allow(), false);
  now = 2000;
  assert.equal(breaker.allow(), true);
  breaker.success();
  assert.equal(breaker.open, false);
  breaker.failure(true);
  assert.equal(breaker.open, true);
});

test("errors are classified without leaking messages", () => {
  assert.deepEqual(classifyVectorError(sqlError("ECONNREFUSED", "connect ECONNREFUSED 10.0.0.5:5432")), {
    kind: "unreachable",
    code: "ECONNREFUSED",
  });
  assert.equal(classifyVectorError(new Error("timeout exceeded when trying to connect")).kind, "unreachable");
  assert.equal(classifyVectorError(sqlError("28P01")).kind, "unreachable");
  assert.equal(classifyVectorError(sqlError("0A000", 'extension "vector" is not available')).kind, "extension_missing");
  assert.equal(classifyVectorError(sqlError("42P01")).kind, "schema_missing");
  assert.equal(classifyVectorError(sqlError("57014")).kind, "timeout");
  assert.deepEqual(classifyVectorError(new Error("password=secret")), { kind: "other", code: "VECTOR_DB_ERROR" });
  assert.deepEqual(classifyVectorError(sqlError("bad code; drop")), { kind: "other", code: "VECTOR_DB_ERROR" });
  assert.equal(classifyVectorError(new VectorUnavailable("extension_outdated", "PGVECTOR_0.7.4")).kind, "extension_missing");
});

function healthyReply(version: string, confirmed: number): Reply {
  return (text) => {
    if (/extversion/.test(text)) return rows({ extversion: version });
    if (/stamp > 0/.test(text)) return rows({ chunks: String(confirmed) });
    return EMPTY;
  };
}

test("health reports unconfigured, unreachable, missing or outdated extension, backfilling, and ready", async () => {
  const at = new Date("2026-12-01T12:00:00Z");
  assert.deepEqual(await probeVectorHealth(null, async () => 0, at), {
    state: "unconfigured",
    backend: "memory",
    detail: "",
    pendingChunks: 0,
    checkedAt: at.toISOString(),
  });

  const down = createVectorRuntime(fakePool(() => EMPTY, sqlError("ECONNREFUSED", "connect ECONNREFUSED 10.0.0.5:5432")));
  const unreachable = await probeVectorHealth(down, async () => 0, at);
  assert.equal(unreachable.state, "unreachable");
  assert.equal(unreachable.detail, "ECONNREFUSED");
  assert.equal(down.breaker.open, true);
  const stillDown = await probeVectorHealth(down, async () => 0, at);
  assert.deepEqual([stillDown.state, stillDown.detail], ["unreachable", "ECONNREFUSED"]);

  const missing = createVectorRuntime(
    fakePool((text) => (/CREATE EXTENSION/.test(text) ? sqlError("0A000", 'extension "vector" is not available') : EMPTY)),
  );
  const noExtension = await probeVectorHealth(missing, async () => 0, at);
  assert.deepEqual([noExtension.state, noExtension.detail], ["extension_missing", "0A000"]);

  const outdated = createVectorRuntime(fakePool(healthyReply("0.7.4", 0)));
  const old = await probeVectorHealth(outdated, async () => 0, at);
  assert.deepEqual([old.state, old.detail], ["extension_missing", "PGVECTOR_0.7.4"]);

  const pool = fakePool(healthyReply("0.8.7", 40));
  const filling = createVectorRuntime(pool);
  const backfilling = await probeVectorHealth(filling, async () => 100, at);
  assert.deepEqual(backfilling, {
    state: "backfilling",
    backend: "pgvector",
    detail: "pgvector 0.8.7",
    pendingChunks: 60,
    checkedAt: at.toISOString(),
  });
  const ready = await probeVectorHealth(filling, async () => 40, at);
  assert.deepEqual([ready.state, ready.pendingChunks], ["ready", 0]);
  assert.equal(pool.log.filter((text) => /CREATE TABLE IF NOT EXISTS kb_files/.test(text)).length, 1);
  assert.ok(pool.log.some((text) => /pg_advisory_xact_lock/.test(text)));
  assert.ok(pool.log.includes("COMMIT"));
});

test("a missing table resets the schema memo so the next use recreates it", async () => {
  let dropped = false;
  const pool = fakePool((text) => {
    if (/extversion/.test(text)) return rows({ extversion: "0.8.7" });
    if (/stamp > 0/.test(text) && dropped) return sqlError("42P01", 'relation "kb_files" does not exist');
    if (/stamp > 0/.test(text)) return rows({ chunks: "0" });
    return EMPTY;
  });
  const runtime = createVectorRuntime(pool);
  assert.equal((await probeVectorHealth(runtime, async () => 0)).state, "ready");
  dropped = true;
  assert.equal((await probeVectorHealth(runtime, async () => 0)).state, "unreachable");
  assert.equal(runtime.memo.base, null);
  dropped = false;
  assert.equal((await probeVectorHealth(runtime, async () => 0)).state, "ready");
  assert.equal(pool.log.filter((text) => /CREATE TABLE IF NOT EXISTS kb_files/.test(text)).length, 2);
});

function allowed(fileId: string, stamp: number, chunkCount: number): AllowedFile {
  return { fileId, filename: `${fileId}.txt`, attributes: {}, stamp, chunkCount };
}

function state(fileId: string, stamp: number, chunkCount: number, dims = 3): [string, VectorFileState] {
  return [fileId, { fileId, dims, stamp, chunkCount, totalLength: chunkCount * 10 }];
}

test("a store is served only when every allowed file matches the main database", () => {
  const files = [allowed("a", 100, 2), allowed("b", 200, 1)];
  const synced = new Map([state("a", 100, 2), state("b", 200, 1), state("c", 300, 4)]);
  assert.deepEqual(storeReadiness(3, files, synced), { ready: true, excluded: ["c"], docs: 3, totalLength: 30 });
  assert.deepEqual(storeReadiness(3, files, new Map([state("a", 100, 2)])), { ready: false, confirm: [] });
  assert.deepEqual(storeReadiness(3, files, new Map([state("a", 100, 2), state("b", 200, 3)])), { ready: false, confirm: [] });
  assert.deepEqual(storeReadiness(4, files, synced), { ready: false, confirm: [] });
  assert.deepEqual(storeReadiness(3, files, new Map([state("a", 100, 2), state("b", 0, 1)])), {
    ready: false,
    confirm: [files[1]],
  });
  assert.deepEqual(storeReadiness(3, [allowed("a", 0, 2)], synced), { ready: false, confirm: [] });
});

test("pgvector candidates use the same hybrid blend as the in-process ranker", () => {
  const ranking = rankingOptions({ hybrid_search: { embedding_weight: 0.6, text_weight: 0.4 } });
  const query: VectorStoreQuery = {
    store: { id: "vs_1", embeddingModel: "m", embeddingDimensions: 0, dimensions: 3, rerankModel: "", expiresAfterDays: null },
    files: [allowed("a", 1, 2)],
    vectors: [Float32Array.from([1, 0, 0])],
    terms: [1, 2],
    ranking,
    candidates: 100,
  };
  const ranked = rankCandidates({
    query,
    similarities: [
      { chunkId: "c1", fileId: "a", position: 0, cosine: 0.5 },
      { chunkId: "c2", fileId: "a", position: 1, cosine: -0.2 },
      { chunkId: "c3", fileId: "gone", position: 0, cosine: 0.9 },
    ],
    lexical: new Map([
      ["c1", 2],
      ["c2", 4],
    ]),
  });
  assert.deepEqual(
    ranked.map((hit) => [hit.chunkId, hit.position, hit.filename, Number(hit.score.toFixed(6))]),
    [
      ["c1", 0, "a.txt", Number(((0.6 * 0.5 + 0.4 * 0.5) / 1).toFixed(6))],
      ["c2", 1, "a.txt", Number(((0.6 * 0 + 0.4 * 1) / 1).toFixed(6))],
    ],
  );
  assert.equal(blendScore(0.5, 0.5, true, ranking), 0.5);
  assert.equal(blendScore(0.5, 1, false, ranking), 0.5);
  assert.equal(lexicalEnabled(rankingOptions({ ranker: "none" }), [1]), false);
  const vectorOnly = rankCandidates({
    query: { ...query, ranking: rankingOptions({ ranker: "none" }) },
    similarities: [{ chunkId: "c1", fileId: "a", position: 0, cosine: 0.5 }],
    lexical: new Map([["c1", 3]]),
  });
  assert.equal(vectorOnly[0]?.score, 0.5);
});

test("without VECTOR_DATABASE_URL the hooks stay inert and search falls back", async () => {
  const health = await vectorHealth();
  assert.equal(health.state, "unconfigured");
  assert.equal(health.backend, "memory");
  const query: VectorStoreQuery = {
    store: { id: "vs_1", embeddingModel: "m", embeddingDimensions: 0, dimensions: 3, rerankModel: "", expiresAfterDays: null },
    files: [allowed("a", 1, 1)],
    vectors: [Float32Array.from([1, 0, 0])],
    terms: [],
    ranking: rankingOptions(null),
    candidates: 100,
  };
  assert.equal(await searchVectorIndex(query), null);
});
