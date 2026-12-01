import "server-only";
import prisma from "@/lib/db/prisma";
import { GateError } from "@/lib/gateway/errors";
import { featureModelPermitted } from "@/lib/gateway/access/gate";
import { attributesOf, matchesFilter } from "@/lib/rag/filters";
import { fileIndexes } from "@/lib/rag/index-cache";
import { queryTerms } from "@/lib/rag/lexical";
import { embedTexts, rerankTexts } from "@/lib/rag/models";
import { scoreFiles } from "@/lib/rag/rank";
import { touchStores, vectorDefaults } from "@/lib/rag/stores";
import { searchVectorIndex } from "@/lib/rag/vector-index";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import type { Principal } from "@/types/gateway";
import type { IndexedFile, ModelChooser, RankingOptions, SearchableStore, SearchHit, SearchRequest } from "@/types/rag";
import type { AllowedFile, RankedChunk } from "@/types/vector-index";

const RERANK_POOL = 50;
const MIN_RERANK_POOL = 20;
const MIN_VECTOR_CANDIDATES = 100;

export async function allowedFiles(store: SearchableStore, request: SearchRequest): Promise<AllowedFile[]> {
  if (!store.dimensions) return [];
  const rows = await prisma.vectorStoreFile.findMany({
    where: { storeId: store.id, status: "completed" },
    select: { fileId: true, filename: true, attributes: true, indexedAt: true, chunkCount: true },
  });
  return rows
    .map((row) => ({
      fileId: row.fileId,
      filename: row.filename,
      attributes: attributesOf(row.attributes),
      stamp: row.indexedAt?.getTime() ?? 0,
      chunkCount: row.chunkCount,
    }))
    .filter((row) => matchesFilter(row.attributes, request.filters));
}

export async function memoryCandidates(input: {
  store: SearchableStore;
  files: AllowedFile[];
  vectors: Float32Array[];
  terms: number[];
  ranking: RankingOptions;
}): Promise<RankedChunk[]> {
  const { store, files } = input;
  const indexes = await fileIndexes(
    store.id,
    store.dimensions,
    files.map((file) => ({ fileId: file.fileId, stamp: file.stamp })),
  );
  const indexed: IndexedFile[] = files.flatMap((file) => {
    const index = indexes.get(file.fileId);
    return index ? [{ fileId: file.fileId, filename: file.filename, attributes: file.attributes, index }] : [];
  });
  const out: RankedChunk[] = [];
  for (const query of input.vectors) {
    for (const scored of scoreFiles(indexed, query, input.terms, input.ranking)) {
      out.push({
        storeId: store.id,
        fileId: scored.file.fileId,
        filename: scored.file.filename,
        attributes: scored.file.attributes,
        chunkId: scored.file.index.ids[scored.slot]!,
        position: scored.file.index.positions[scored.slot] ?? 0,
        score: scored.score,
      });
    }
  }
  return out;
}

function vectorCandidates(request: SearchRequest): number {
  return Math.max(MIN_VECTOR_CANDIDATES, RERANK_POOL, request.maxResults * 4);
}

async function queryVectors(
  principal: Principal,
  endpoint: string,
  stores: SearchableStore[],
  queries: string[],
): Promise<Map<string, Float32Array[]>> {
  const groups = new Map<string, SearchableStore[]>();
  for (const store of stores) {
    const key = `${store.embeddingModel}\u0000${store.embeddingDimensions}`;
    groups.set(key, [...(groups.get(key) ?? []), store]);
  }
  const out = new Map<string, Float32Array[]>();
  for (const members of groups.values()) {
    const first = members[0]!;
    const vectors = await embedTexts({
      principal,
      endpoint,
      model: first.embeddingModel,
      dimensions: first.embeddingDimensions,
      texts: queries,
    });
    for (const store of members) {
      const dims = vectors[0]?.length ?? 0;
      if (store.dimensions && dims !== store.dimensions) {
        throw new GateError(
          400,
          "invalid_request",
          `embedding model ${store.embeddingModel} now returns ${dims} dimensions but vector store ${store.id} holds ${store.dimensions}`,
          { param: "vector_store_id" },
        );
      }
      out.set(store.id, vectors);
    }
  }
  return out;
}

async function rerankModel(
  principal: Principal,
  stores: SearchableStore[],
  request: SearchRequest,
): Promise<{ model: string; chosenBy: ModelChooser }> {
  if (request.ranking.ranker === "none") return { model: "", chosenBy: "admin" };
  if (request.rerankModel !== null) return { model: request.rerankModel, chosenBy: "caller" };
  const configured = stores.find((store) => store.rerankModel)?.rerankModel || (await vectorDefaults()).rerank_model;
  const permitted = Boolean(configured) && (await featureModelPermitted(principal, configured));
  return { model: permitted ? configured : "", chosenBy: "admin" };
}

async function chunkTexts(ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await prisma.vectorChunk.findMany({ where: { id: { in: ids } }, select: { id: true, text: true } });
  return new Map(rows.map((row) => [row.id, row.text]));
}

async function markStoresActive(stores: SearchableStore[]): Promise<void> {
  try {
    await touchStores(stores);
  } catch (err) {
    logger.warn("rag.touch_stores_failed", { stores: stores.map((store) => store.id), ...errorFields(err) });
  }
}

export async function searchStores(input: {
  principal: Principal;
  endpoint: string;
  stores: SearchableStore[];
  request: SearchRequest;
}): Promise<SearchHit[]> {
  const { principal, request } = input;
  const files = new Map<string, AllowedFile[]>();
  for (const store of input.stores) files.set(store.id, await allowedFiles(store, request));
  const searchable = input.stores.filter((store) => files.get(store.id)?.length);
  if (!searchable.length) {
    void markStoresActive(input.stores);
    return [];
  }
  const vectors = await queryVectors(principal, input.endpoint, searchable, request.queries);
  const terms = queryTerms(request.queries);
  const best = new Map<string, RankedChunk>();
  for (const store of searchable) {
    const query = {
      store,
      files: files.get(store.id) ?? [],
      vectors: vectors.get(store.id) ?? [],
      terms,
      ranking: request.ranking,
    };
    const candidates =
      (await searchVectorIndex({ ...query, candidates: vectorCandidates(request) })) ?? (await memoryCandidates(query));
    for (const candidate of candidates) {
      const seen = best.get(candidate.chunkId);
      if (!seen || seen.score < candidate.score) best.set(candidate.chunkId, candidate);
    }
  }
  let ranked = [...best.values()].sort((a, b) => b.score - a.score);
  const reranker = await rerankModel(principal, searchable, request);
  const texts = new Map<string, string>();
  if (reranker.model && ranked.length) {
    const pool = ranked.slice(0, Math.min(RERANK_POOL, Math.max(MIN_RERANK_POOL, request.maxResults * 3)));
    const loaded = await chunkTexts(pool.map((candidate) => candidate.chunkId));
    for (const [id, text] of loaded) texts.set(id, text);
    const results = await rerankTexts({
      principal,
      endpoint: input.endpoint,
      model: reranker.model,
      chosenBy: reranker.chosenBy,
      query: request.queries.join("\n"),
      documents: pool.map((candidate) => texts.get(candidate.chunkId) ?? ""),
    });
    ranked = results
      .filter((result) => result.index >= 0 && result.index < pool.length)
      .map((result) => ({ ...pool[result.index]!, score: result.score }))
      .sort((a, b) => b.score - a.score);
  }
  const top = ranked.filter((candidate) => candidate.score >= request.ranking.scoreThreshold).slice(0, request.maxResults);
  const missing = top.map((candidate) => candidate.chunkId).filter((id) => !texts.has(id));
  for (const [id, text] of await chunkTexts(missing)) texts.set(id, text);
  void markStoresActive(input.stores);
  return top.map((candidate) => ({
    storeId: candidate.storeId,
    fileId: candidate.fileId,
    filename: candidate.filename,
    chunkId: candidate.chunkId,
    position: candidate.position,
    score: candidate.score,
    attributes: candidate.attributes,
    text: texts.get(candidate.chunkId) ?? "",
  }));
}

export function hitJson(hit: SearchHit) {
  return {
    file_id: hit.fileId,
    filename: hit.filename,
    score: hit.score,
    attributes: hit.attributes,
    content: [{ type: "text", text: hit.text }],
  };
}
