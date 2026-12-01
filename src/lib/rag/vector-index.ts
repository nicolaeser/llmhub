import "server-only";

import type { VectorHealth } from "@/types/knowledge";
import type { SearchHit, SearchRequest, SearchableStore, TextChunk } from "@/types/rag";

type FileKey = { storeId: string; fileId: string };

export type VectorQuery = {
  store: SearchableStore;
  vectors: Float32Array[];
  request: SearchRequest;
};

export async function vectorHealth(): Promise<VectorHealth> {
  return {
    state: "unconfigured",
    backend: "memory",
    detail: "",
    pendingChunks: 0,
    checkedAt: new Date().toISOString(),
  };
}

export async function indexFileVectors(key: FileKey, chunks: TextChunk[], vectors: Float32Array[]): Promise<void> {
  void key;
  void chunks;
  void vectors;
}

export async function dropFileVectors(storeId: string, fileIds: string[]): Promise<void> {
  void storeId;
  void fileIds;
}

export async function dropStoreVectors(storeId: string): Promise<void> {
  void storeId;
}

export async function searchVectorIndex(query: VectorQuery): Promise<SearchHit[] | null> {
  void query;
  return null;
}
