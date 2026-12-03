import "server-only";
import type { Condition } from "@prisma/orm-postgres/orm-client";
import db, { type Tx } from "@/lib/db/prisma";
import { atomic } from "@/lib/db/sql";
import type { RowInput } from "@/lib/db/types";
import { assertBudget } from "@/lib/gateway/billing/billing";
import { GateError } from "@/lib/gateway/errors";
import { getObject } from "@/lib/gateway/storage/objects";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { chunkText } from "@/lib/rag/chunking";
import { extractDocument } from "@/lib/rag/extract";
import { evictFiles } from "@/lib/rag/index-cache";
import { indexFileVectors } from "@/lib/rag/vector-index";
import { encodeTerms, termBag } from "@/lib/rag/lexical";
import { embedTexts, ocrDocument } from "@/lib/rag/models";
import { ingestPrincipal, touchStores, vectorDefaults } from "@/lib/rag/stores";
import { encodeVector } from "@/lib/rag/vectors";
import type { Principal } from "@/types/gateway";
import type { TextChunk, VectorFileError } from "@/types/rag";

export const INGEST_ENDPOINT = "vector_store:ingest";
const LEASE_MS = 10 * 60_000;
const RETRY_BASE_MS = 60_000;
const MAX_ATTEMPTS = 3;
const EMBED_BATCH = 64;
const EMBED_BATCH_CHARS = 300_000;
const INSERT_BATCH = 200;
const CONCURRENCY = 2;
const COMMIT_TIMEOUT_MS = 120_000;
const STATE_KEY = Symbol.for("llmhub.rag.ingest");

type FileKey = { storeId: string; fileId: string };

type Claim = { key: FileKey; generation: number };

type FileChanges = Partial<RowInput<"VectorStoreFile">>;

type LeaseFields = { leaseUntil: { isNull(): Condition; lt(value: Date): Condition } };

type Logic = { and(...conditions: Condition[]): Condition; or(...conditions: Condition[]): Condition };

class IngestFailure extends Error {
  constructor(readonly error: VectorFileError) {
    super(error.message);
  }
}

function fail(code: VectorFileError["code"], message: string): never {
  throw new IngestFailure({ code, message });
}

function leaseFree(now: Date) {
  return (file: LeaseFields, { fns }: { fns: Logic }) => fns.or(file.leaseUntil.isNull(), file.leaseUntil.lt(now));
}

function claimable(now: Date) {
  return db.orm.public.VectorStoreFile.where({ status: "in_progress" }).where(leaseFree(now));
}

function owned(claim: Claim) {
  return { ...claim.key, generation: claim.generation, status: "in_progress" };
}

async function renewLease(claim: Claim): Promise<boolean> {
  const renewed = await db.orm.public.VectorStoreFile.where(owned(claim)).updateAndCount({
    leaseUntil: new Date(Date.now() + LEASE_MS),
  });
  return renewed === 1;
}

function embedBatches(chunks: TextChunk[]): TextChunk[][] {
  const batches: TextChunk[][] = [];
  let current: TextChunk[] = [];
  let chars = 0;
  for (const chunk of chunks) {
    if (current.length && (current.length >= EMBED_BATCH || chars + chunk.text.length > EMBED_BATCH_CHARS)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(chunk);
    chars += chunk.text.length;
  }
  if (current.length) batches.push(current);
  return batches;
}

function classify(err: unknown, attempts: number): { retry: boolean; error: VectorFileError } {
  if (err instanceof IngestFailure) return { retry: false, error: err.error };
  if (err instanceof GateError) {
    if (err.code === "pii_blocked") {
      return { retry: false, error: { code: "invalid_file", message: "the file was blocked by the PII policy" } };
    }
    if (err.code === "budget_exceeded") return { retry: false, error: { code: "rate_limit_exceeded", message: err.message } };
    const transient = err.status >= 500 || err.status === 429;
    return {
      retry: transient && attempts < MAX_ATTEMPTS,
      error: { code: err.status === 429 ? "rate_limit_exceeded" : "server_error", message: err.message },
    };
  }
  return {
    retry: attempts < MAX_ATTEMPTS,
    error: { code: "server_error", message: "the file could not be processed" },
  };
}

async function documentText(
  principal: Principal,
  file: { filename: string; contentType: string; payload: Uint8Array },
  ocrModel: string,
): Promise<string> {
  const extraction = extractDocument(file);
  if (extraction.kind === "error") fail(extraction.error.code, extraction.error.message);
  if (extraction.kind === "text") return extraction.text;
  const model = ocrModel || (await vectorDefaults()).ocr_model;
  if (!model) {
    fail(
      "unsupported_file",
      "PDF and image files need an OCR model; set ocr_model on the vector store or a default in Settings",
    );
  }
  await assertBudget(principal);
  return ocrDocument({ principal, endpoint: INGEST_ENDPOINT, model, document: extraction.document });
}

async function embedChunks(
  claim: Claim,
  principal: Principal,
  store: { embeddingModel: string; embeddingDimensions: number },
  chunks: TextChunk[],
): Promise<Float32Array[] | null> {
  const vectors: Float32Array[] = [];
  for (const batch of embedBatches(chunks)) {
    if (!(await renewLease(claim))) return null;
    await assertBudget(principal);
    vectors.push(
      ...(await embedTexts({
        principal,
        endpoint: INGEST_ENDPOINT,
        model: store.embeddingModel,
        dimensions: store.embeddingDimensions,
        texts: batch.map((chunk) => chunk.text),
      })),
    );
  }
  return vectors;
}

async function settleDimensions(storeId: string, dims: number): Promise<void> {
  await db.orm.public.VectorStore.where({ id: storeId, dimensions: 0 }).updateAndCount({ dimensions: dims });
  const store = await db.orm.public.VectorStore.where({ id: storeId }).select("dimensions").first();
  if (store && store.dimensions !== dims) {
    fail("server_error", `the embedding model returned ${dims} dimensions but this vector store uses ${store.dimensions}`);
  }
}

async function writeChunks(tx: Tx, key: FileKey, chunks: TextChunk[], vectors: Float32Array[]): Promise<number> {
  await tx.orm.public.VectorChunk.where(key).deleteAndCount();
  let bytes = 0;
  for (let i = 0; i < chunks.length; i += INSERT_BATCH) {
    const data = chunks.slice(i, i + INSERT_BATCH).map((chunk, offset) => {
      const embedding = encodeVector(vectors[i + offset]!);
      const terms = encodeTerms(termBag(chunk.text));
      bytes += Buffer.byteLength(chunk.text) + embedding.byteLength + terms.byteLength;
      return {
        ...key,
        position: chunk.position,
        text: chunk.text,
        tokens: chunk.tokens,
        embedding: new Uint8Array(embedding),
        terms: new Uint8Array(terms),
      };
    });
    await tx.orm.public.VectorChunk.createAndCount(data);
  }
  return bytes;
}

async function commitChunks(claim: Claim, chunks: TextChunk[], vectors: Float32Array[]): Promise<number | null> {
  return db.transaction(
    async (tx) => {
      const held = await tx.orm.public.VectorStoreFile.where(owned(claim)).updateAndCount({
        leaseUntil: new Date(Date.now() + LEASE_MS),
      });
      if (held !== 1) return null;
      return writeChunks(tx, claim.key, chunks, vectors);
    },
    { timeout: COMMIT_TIMEOUT_MS },
  );
}

async function finish(claim: Claim, data: FileChanges): Promise<boolean> {
  const done = await db.orm.public.VectorStoreFile.where(owned(claim)).updateAndCount(data);
  evictFiles(claim.key.storeId, [claim.key.fileId]);
  if (done === 0) {
    await db.transaction(async (tx) => {
      const row = await tx.orm.public.VectorStoreFile.where(claim.key).select("generation", "status").first();
      if (row && row.generation === claim.generation && row.status !== "in_progress" && row.status !== "completed") {
        await tx.orm.public.VectorChunk.where(claim.key).deleteAndCount();
      }
    });
  }
  return done === 1;
}

async function ingest(claim: Claim): Promise<void> {
  const key = claim.key;
  const found = await db.orm.public.VectorStoreFile.where(key).include("store").first();
  const row = found?.store ? { ...found, store: found.store } : null;
  if (!row || row.status !== "in_progress" || row.generation !== claim.generation) return;
  try {
    if (row.attempts > MAX_ATTEMPTS) fail("server_error", "the file could not be processed after several attempts");
    const principal = await ingestPrincipal(row.ingestBy, row.store);
    if (!principal) fail("server_error", "the key or user that added this file is no longer active");
    const object = await getObject(row.fileId);
    if (!object || object.kind !== "file") fail("invalid_file", "the file no longer exists");
    const text = await documentText(principal, object, row.store.ocrModel);
    const chunks = chunkText(text, { maxTokens: row.chunkMaxTokens, overlapTokens: row.chunkOverlapTokens });
    if (!chunks.length) fail("invalid_file", "the file contains no text");
    const vectors = await embedChunks(claim, principal, row.store, chunks);
    if (!vectors) return;
    await settleDimensions(row.storeId, vectors[0]!.length);
    const usageBytes = await commitChunks(claim, chunks, vectors);
    if (usageBytes === null) return;
    await indexFileVectors(claim.key, chunks, vectors).catch((err) => {
      logger.warn("rag.vector_index_failed", { ...claim.key, ...errorFields(err) });
    });
    const done = await finish(claim, {
      status: "completed",
      usageBytes,
      chunkCount: chunks.length,
      indexedAt: new Date(),
      lastError: null,
      leaseUntil: null,
    });
    if (done) await touchStores([row.store]);
  } catch (err) {
    const outcome = classify(err, row.attempts);
    if (outcome.retry) {
      await db.orm.public.VectorStoreFile.where(owned(claim)).updateAndCount({
        leaseUntil: new Date(Date.now() + RETRY_BASE_MS * Math.max(1, row.attempts)),
        lastError: outcome.error,
      });
      return;
    }
    await finish(claim, { status: "failed", lastError: outcome.error, leaseUntil: null, usageBytes: 0, chunkCount: 0 });
  }
}

async function claimNext(): Promise<Claim | null> {
  for (let tries = 0; tries < 5; tries++) {
    const now = new Date();
    const next = await claimable(now)
      .orderBy((file) => file.createdAt.asc())
      .select("storeId", "fileId", "generation")
      .first();
    if (!next) return null;
    const key = { storeId: next.storeId, fileId: next.fileId };
    const claimed = await db.transaction(async (tx) => {
      const locked = await tx.orm.public.VectorStoreFile.where({ ...key, generation: next.generation, status: "in_progress" })
        .where(leaseFree(now))
        .select("generation")
        .forUpdate()
        .first();
      if (!locked) return 0;
      return atomic.increment(
        tx,
        "VectorStoreFile",
        { ...key, generation: next.generation, status: "in_progress" },
        { attempts: 1 },
        { leaseUntil: new Date(now.getTime() + LEASE_MS) },
      );
    });
    if (claimed === 1) return { key, generation: next.generation };
  }
  return null;
}

type IngestState = { running: number };

function ingestState(): IngestState {
  const g = globalThis as unknown as Record<symbol, IngestState>;
  g[STATE_KEY] ??= { running: 0 };
  return g[STATE_KEY];
}

async function drain(): Promise<void> {
  const state = ingestState();
  state.running += 1;
  try {
    for (;;) {
      const claim = await claimNext();
      if (!claim) return;
      await ingest(claim).catch((err) => {
        logger.error("vector_store.ingest_failed", { ...claim.key, ...errorFields(err) });
      });
    }
  } finally {
    state.running -= 1;
  }
}

export function kickIngest(): void {
  for (let slot = ingestState().running; slot < CONCURRENCY; slot++) {
    void drain().catch((err) => {
      logger.error("vector_store.drain_failed", errorFields(err));
    });
  }
}

export async function runPendingIngests(): Promise<number> {
  const { count: pending } = await claimable(new Date()).aggregate((aggregate) => ({ count: aggregate.count() }));
  if (pending) kickIngest();
  return pending;
}
