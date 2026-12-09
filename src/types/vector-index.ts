import type { Attributes, RankingOptions, SearchableStore } from "@/types/rag";

export type VectorRow = Record<string, unknown>;

export type VectorQueryResult = { rows: VectorRow[]; rowCount: number | null };

export type VectorSession = {
  query: (text: string, params?: unknown[]) => Promise<VectorQueryResult>;
};

export type VectorDb = VectorSession & {
  transaction: <T>(work: (session: VectorSession) => Promise<T>) => Promise<T>;
};

export type VectorFileState = {
  fileId: string;
  dims: number;
  stamp: number;
  chunkCount: number;
  totalLength: number;
};

export type MirroredChunk = {
  chunkId: string;
  position: number;
  embedding: Float32Array;
  hashes: Uint32Array;
  freqs: Uint16Array;
  length: number;
};

export type AllowedFile = {
  fileId: string;
  filename: string;
  attributes: Attributes;
  stamp: number;
  chunkCount: number;
};

export type RankedChunk = {
  storeId: string;
  fileId: string;
  filename: string;
  attributes: Attributes;
  chunkId: string;
  position: number;
  score: number;
};

export type VectorStoreQuery = {
  store: SearchableStore;
  files: AllowedFile[];
  vectors: Float32Array[];
  terms: number[];
  ranking: RankingOptions;
  candidates: number;
};

export type ChunkSimilarity = { chunkId: string; fileId: string; position: number; cosine: number };

export type CorpusStats = { docs: number; avgLength: number };

export type ScanPlan = { mode: "exact" } | { mode: "hnsw"; efSearch: number; maxScanTuples: number };

export type BackfillProgress = { mirrored: number; confirmed: number; removed: number };
