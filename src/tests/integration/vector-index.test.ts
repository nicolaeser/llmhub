import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { Pool } from "pg";
import { assertDisposableDatabaseUrl, services } from "../support/service-env";
import type { Attributes, SearchableStore, SearchRequest } from "@/types/rag";
import type { RankedChunk, VectorStoreQuery } from "@/types/vector-index";

const vectorUrl = services.VECTOR_DATABASE_URL;
const skip = vectorUrl ? false : "VECTOR_DATABASE_URL does not point at a disposable vector database";
const DIMS = 8;
const WORDS = Array.from({ length: 60 }, (_, i) => `term${i.toString(36)}word`);

if (vectorUrl) {
  const url = assertDisposableDatabaseUrl({ NODE_ENV: process.env.NODE_ENV, DATABASE_URL: vectorUrl }, "vector index tests");
  const main = new URL(process.env.DATABASE_URL ?? "");
  assert.notEqual(`${url.host}${url.pathname}`, `${main.host}${main.pathname}`, "the vector database must differ from DATABASE_URL");
  process.env.VECTOR_DATABASE_URL = vectorUrl;
}

type Modules = {
  prisma: (typeof import("@/lib/db/prisma"))["default"];
  index: typeof import("@/lib/rag/vector-index");
  search: typeof import("@/lib/rag/search");
  health: typeof import("@/lib/rag/vector-db/health");
  client: typeof import("@/lib/rag/vector-db/client");
  schema: typeof import("@/lib/rag/vector-db/schema");
  lexical: typeof import("@/lib/rag/lexical");
  vectors: typeof import("@/lib/rag/vectors");
  rank: typeof import("@/lib/rag/rank");
  closeDatabase: () => Promise<void>;
};

let m: Modules;
let admin: Pool;

before(async () => {
  if (!vectorUrl) return;
  m = {
    prisma: (await import("@/lib/db/prisma")).default,
    index: await import("@/lib/rag/vector-index"),
    search: await import("@/lib/rag/search"),
    health: await import("@/lib/rag/vector-db/health"),
    client: await import("@/lib/rag/vector-db/client"),
    schema: await import("@/lib/rag/vector-db/schema"),
    lexical: await import("@/lib/rag/lexical"),
    vectors: await import("@/lib/rag/vectors"),
    rank: await import("@/lib/rag/rank"),
    closeDatabase: (await import("./support/database")).closeDatabase,
  };
  admin = new Pool({ connectionString: vectorUrl, max: 2 });
  await m.prisma.vectorStore.deleteMany({ where: { id: { startsWith: "vs_it_" } } });
  await dropVectorTables();
});

after(async () => {
  if (!vectorUrl) return;
  await admin.end();
  await m.closeDatabase();
});

async function dropVectorTables(): Promise<void> {
  const tables = await admin.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename LIKE 'kb\\_%'",
  );
  for (const { tablename } of tables.rows) await admin.query(`DROP TABLE IF EXISTS "${tablename}" CASCADE`);
}

function seeded(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function embedding(next: () => number): Float32Array {
  return m.vectors.normalizeVector(Array.from({ length: DIMS }, () => next() * 2 - 1));
}

function chunkText(next: () => number): string {
  return Array.from({ length: 12 }, () => WORDS[Math.floor(next() * next() * WORDS.length)]!).join(" ");
}

async function createStore(): Promise<SearchableStore> {
  const row = await m.prisma.vectorStore.create({
    data: { id: `vs_it_${randomBytes(6).toString("hex")}`, embeddingModel: "it-embed", dimensions: DIMS },
  });
  return {
    id: row.id,
    embeddingModel: row.embeddingModel,
    embeddingDimensions: row.embeddingDimensions,
    dimensions: row.dimensions,
    rerankModel: row.rerankModel,
    expiresAfterDays: row.expiresAfterDays,
  };
}

async function writeChunks(storeId: string, fileId: string, seed: number, count: number) {
  const next = seeded(seed);
  const chunks = Array.from({ length: count }, (_, position) => ({ position, text: chunkText(next), vector: embedding(next) }));
  for (let i = 0; i < chunks.length; i += 500) {
    await m.prisma.vectorChunk.createMany({
      data: chunks.slice(i, i + 500).map((chunk) => ({
        storeId,
        fileId,
        position: chunk.position,
        text: chunk.text,
        tokens: 12,
        embedding: new Uint8Array(m.vectors.encodeVector(chunk.vector)),
        terms: new Uint8Array(m.lexical.encodeTerms(m.lexical.termBag(chunk.text))),
      })),
    });
  }
  return chunks;
}

async function seedFile(
  store: SearchableStore,
  input: { seed: number; count: number; attributes?: Attributes; status?: string },
): Promise<{ fileId: string; chunks: { position: number; text: string; vector: Float32Array }[] }> {
  const object = await m.prisma.storedObject.create({ data: { kind: "file", filename: `it-${input.seed}.txt` } });
  const completed = (input.status ?? "completed") === "completed";
  await m.prisma.vectorStoreFile.create({
    data: {
      storeId: store.id,
      fileId: object.id,
      status: input.status ?? "completed",
      filename: `it-${input.seed}.txt`,
      attributes: input.attributes ?? {},
      chunkMaxTokens: 800,
      chunkOverlapTokens: 400,
      chunkCount: completed ? input.count : 0,
      indexedAt: completed ? new Date() : null,
    },
  });
  return { fileId: object.id, chunks: await writeChunks(store.id, object.id, input.seed, input.count) };
}

function request(queries: string[], overrides: Partial<SearchRequest> = {}): SearchRequest {
  return { queries, filters: null, maxResults: 10, ranking: m.rank.rankingOptions(null), rerankModel: null, ...overrides };
}

async function storeQuery(store: SearchableStore, req: SearchRequest, seed: number): Promise<VectorStoreQuery> {
  const next = seeded(seed);
  return {
    store,
    files: await m.search.allowedFiles(store, req),
    vectors: req.queries.map(() => embedding(next)),
    terms: m.lexical.queryTerms(req.queries),
    ranking: req.ranking,
    candidates: 100,
  };
}

function best(candidates: RankedChunk[], n: number): RankedChunk[] {
  const top = new Map<string, RankedChunk>();
  for (const candidate of candidates) {
    const seen = top.get(candidate.chunkId);
    if (!seen || seen.score < candidate.score) top.set(candidate.chunkId, candidate);
  }
  return [...top.values()].sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId)).slice(0, n);
}

async function compareBackends(query: VectorStoreQuery, minOverlap: number): Promise<RankedChunk[]> {
  const served = await m.index.searchVectorIndex(query);
  assert.ok(served, "pgvector serves the store");
  const memory = best(await m.search.memoryCandidates(query), 10);
  const vector = best(served, 10);
  assert.equal(vector.length, memory.length);
  const memoryScores = new Map(memory.map((hit) => [hit.chunkId, hit]));
  const shared = vector.filter((hit) => memoryScores.has(hit.chunkId));
  assert.ok(shared.length >= minOverlap, `top-10 overlap ${shared.length} < ${minOverlap}`);
  for (const hit of shared) {
    const other = memoryScores.get(hit.chunkId)!;
    assert.ok(Math.abs(hit.score - other.score) < 0.02, `${hit.chunkId}: ${hit.score} vs ${other.score}`);
    assert.deepEqual(
      [hit.storeId, hit.fileId, hit.filename, hit.position, hit.attributes],
      [other.storeId, other.fileId, other.filename, other.position, other.attributes],
    );
  }
  return vector;
}

async function syncUntilIdle(): Promise<number> {
  let total = 0;
  for (let tick = 0; tick < 20; tick++) {
    const changed = await m.index.syncVectorIndex();
    total += changed;
    if (!changed) return total;
  }
  return total;
}

async function vectorRows(storeId: string, fileId?: string): Promise<number> {
  const params = fileId ? [storeId, fileId] : [storeId];
  const filter = fileId ? "store_id = $1 AND file_id = $2" : "store_id = $1";
  const lexical = await admin.query(`SELECT count(*)::int AS n FROM kb_lexical WHERE ${filter}`, params);
  const files = await admin.query(`SELECT count(*)::int AS n FROM kb_files WHERE ${filter}`, params);
  const chunks = await admin.query(`SELECT count(*)::int AS n FROM kb_chunks_${DIMS} WHERE ${filter}`, params);
  return Number(lexical.rows[0].n) + Number(files.rows[0].n) + Number(chunks.rows[0].n);
}

let storeA: SearchableStore;
let filesA: { fileId: string }[] = [];

test("the schema bootstrap is idempotent under concurrent starts", { skip }, async () => {
  const runtimes = [0, 1, 2].map(() =>
    m.client.createVectorRuntime(new Pool({ connectionString: vectorUrl, max: 2 }) as unknown as import("@/lib/rag/vector-db/client").PoolLike),
  );
  const versions = await Promise.all(runtimes.slice(0, 2).map((runtime) => m.schema.ensureSchema(runtime)));
  assert.equal(versions[0], versions[1]);
  await Promise.all(runtimes.slice(0, 2).map((runtime) => m.schema.ensureDims(runtime, DIMS)));
  await m.schema.ensureSchema(runtimes[2]!);
  await m.schema.ensureDims(runtimes[2]!, DIMS);
  const meta = await admin.query("SELECT value FROM kb_meta WHERE key = 'schema_version'");
  assert.equal(meta.rows[0]?.value, "1");
  const indexes = await admin.query("SELECT indexname FROM pg_indexes WHERE tablename = $1 ORDER BY indexname", [`kb_chunks_${DIMS}`]);
  assert.deepEqual(
    indexes.rows.map((row) => row.indexname),
    [`kb_chunks_${DIMS}_file`, `kb_chunks_${DIMS}_hnsw`, `kb_chunks_${DIMS}_pkey`],
  );
});

test("the backfill copies existing files and health reports its progress", { skip }, async () => {
  storeA = await createStore();
  filesA = [];
  for (const [seed, attributes] of [
    [11, { lang: "de" }],
    [12, { lang: "en" }],
    [13, { lang: "en", year: 2026 }],
  ] as const) {
    filesA.push(await seedFile(storeA, { seed, count: 60, attributes }));
  }
  m.health.forgetVectorHealth();
  const before = await m.index.vectorHealth();
  assert.equal(before.state, "backfilling");
  assert.equal(before.backend, "pgvector");
  assert.ok(before.pendingChunks >= 180);
  assert.equal(await m.index.searchVectorIndex(await storeQuery(storeA, request(["anything"]), 1)), null);
  assert.ok((await syncUntilIdle()) >= 3);
  m.health.forgetVectorHealth();
  const after = await m.index.vectorHealth();
  assert.deepEqual([after.state, after.pendingChunks], ["ready", 0]);
  const stamps = await admin.query("SELECT file_id, stamp, chunk_count FROM kb_files WHERE store_id = $1", [storeA.id]);
  const main = await m.prisma.vectorStoreFile.findMany({ where: { storeId: storeA.id }, select: { fileId: true, indexedAt: true } });
  assert.equal(stamps.rows.length, 3);
  for (const row of stamps.rows) {
    const file = main.find((item) => item.fileId === row.file_id);
    assert.equal(Number(row.stamp), file?.indexedAt?.getTime());
    assert.equal(Number(row.chunk_count), 60);
  }
});

test("pgvector search returns the same hits as the in-process search", { skip }, async () => {
  const queries = [
    request([`${WORDS[0]} ${WORDS[1]} ${WORDS[5]}`]),
    request([WORDS[2]!, `${WORDS[3]} ${WORDS[7]}`]),
    request([`${WORDS[0]} ${WORDS[4]}`], { filters: { type: "eq", key: "lang", value: "en" } }),
    request([WORDS[1]!], { ranking: m.rank.rankingOptions({ ranker: "none" }) }),
    request(["zzz unmatched words"], { ranking: m.rank.rankingOptions({ hybrid_search: { embedding_weight: 0.2, text_weight: 0.8 } }) }),
  ];
  for (const [i, req] of queries.entries()) {
    const query = await storeQuery(storeA, req, 100 + i);
    const hits = await compareBackends(query, 9);
    if (req.filters) assert.ok(hits.every((hit) => hit.attributes.lang === "en"));
  }
});

test("large stores search through HNSW with an iterative scan and stay close to the exact ranking", { skip }, async () => {
  const store = await createStore();
  for (const seed of [21, 22, 23]) await seedFile(store, { seed, count: 4_000 });
  await syncUntilIdle();
  for (const [i, words] of [[WORDS[0], WORDS[9]], [WORDS[3], WORDS[1]]].entries()) {
    await compareBackends(await storeQuery(store, request([words.join(" ")]), 200 + i), 8);
  }
  const vectorOnly = request([WORDS[0]!], { ranking: m.rank.rankingOptions({ ranker: "none" }) });
  await compareBackends(await storeQuery(store, vectorOnly, 300), 8);
  await m.prisma.vectorStore.delete({ where: { id: store.id } });
  await m.index.dropStoreVectors(store.id);
  assert.equal(await vectorRows(store.id), 0);
});

test("hook writes are confirmed on first search and a stale file falls back until the sweep repairs it", { skip }, async () => {
  const file = await seedFile(storeA, { seed: 31, count: 20, status: "in_progress" });
  const key = { storeId: storeA.id, fileId: file.fileId };
  await m.index.indexFileVectors(key, file.chunks.map((chunk) => ({ text: chunk.text, tokens: 12, position: chunk.position })), file.chunks.map((chunk) => chunk.vector));
  const pending = await admin.query("SELECT stamp, chunk_count FROM kb_files WHERE store_id = $1 AND file_id = $2", [storeA.id, file.fileId]);
  assert.deepEqual([Number(pending.rows[0]?.stamp), Number(pending.rows[0]?.chunk_count)], [0, 20]);
  const indexedAt = new Date();
  await m.prisma.vectorStoreFile.update({
    where: { storeId_fileId: key },
    data: { status: "completed", chunkCount: 20, indexedAt },
  });
  const req = request([`${WORDS[0]} ${WORDS[2]}`]);
  await compareBackends(await storeQuery(storeA, req, 400), 9);
  const confirmed = await admin.query("SELECT stamp FROM kb_files WHERE store_id = $1 AND file_id = $2", [storeA.id, file.fileId]);
  assert.equal(Number(confirmed.rows[0]?.stamp), indexedAt.getTime());

  await m.prisma.vectorChunk.deleteMany({ where: key });
  await writeChunks(storeA.id, file.fileId, 32, 20);
  await m.prisma.vectorStoreFile.update({ where: { storeId_fileId: key }, data: { indexedAt: new Date(indexedAt.getTime() + 1000) } });
  assert.equal(await m.index.searchVectorIndex(await storeQuery(storeA, req, 401)), null);
  const dirty = await admin.query("SELECT key FROM kb_meta WHERE key = $1", [`dirty_store:${storeA.id}`]);
  assert.equal(dirty.rows.length, 1);
  assert.ok((await m.index.syncVectorIndex()) >= 1);
  assert.equal((await admin.query("SELECT key FROM kb_meta WHERE key = $1", [`dirty_store:${storeA.id}`])).rows.length, 0);
  await compareBackends(await storeQuery(storeA, req, 402), 9);
});

test("dropped files, deleted files, and dropped stores leave no vector rows", { skip }, async () => {
  const [first, second] = filesA;
  assert.ok((await vectorRows(storeA.id, first!.fileId)) > 0);
  await m.index.dropFileVectors(storeA.id, [first!.fileId]);
  assert.equal(await vectorRows(storeA.id, first!.fileId), 0);
  await m.prisma.vectorStoreFile.delete({ where: { storeId_fileId: { storeId: storeA.id, fileId: second!.fileId } } });
  await m.index.syncVectorIndex();
  assert.equal(await vectorRows(storeA.id, second!.fileId), 0);
});

test("an emptied vector database rebuilds itself from the main database", { skip }, async () => {
  const req = request([`${WORDS[0]} ${WORDS[1]}`]);
  await m.index.syncVectorIndex();
  await dropVectorTables();
  assert.equal(await m.index.searchVectorIndex(await storeQuery(storeA, req, 500)), null);
  await syncUntilIdle();
  await compareBackends(await storeQuery(storeA, req, 501), 9);
  m.health.forgetVectorHealth();
  assert.equal((await m.index.vectorHealth()).state, "ready");
});
