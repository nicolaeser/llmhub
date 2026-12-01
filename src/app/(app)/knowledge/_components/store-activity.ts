import type { KnowledgeDocumentView, KnowledgeSourceView } from "@/types/knowledge";
import type { VectorStoreView } from "@/types/rag";

export function storeBusy(store: Pick<VectorStoreView, "status" | "activeSources">): boolean {
  return store.status === "in_progress" || store.activeSources > 0;
}

export function busyStoreIds(stores: Pick<VectorStoreView, "id" | "status" | "activeSources">[]): string[] {
  return stores.filter(storeBusy).map((store) => store.id);
}

export function mergeStores(current: VectorStoreView[], fresh: VectorStoreView[]): VectorStoreView[] {
  const byId = new Map(fresh.map((store) => [store.id, store]));
  return current.map((store) => byId.get(store.id) ?? store);
}

export function detailBusy(
  documents: Pick<KnowledgeDocumentView, "status">[],
  sources: Pick<KnowledgeSourceView, "status">[],
): boolean {
  return (
    documents.some((document) => document.status === "in_progress") ||
    sources.some((source) => source.status === "queued" || source.status === "running")
  );
}
