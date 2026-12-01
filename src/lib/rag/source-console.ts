import "server-only";

import db from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { deleteSource, requestSourceRun, sourceView, sourceViews } from "@/lib/rag/sources";
import type { KnowledgeSourceRow, KnowledgeSourceView } from "@/types/knowledge";
import type { VectorStoreRow } from "@/types/rag";

export async function storeSource(store: VectorStoreRow, id: string): Promise<KnowledgeSourceRow> {
  const row = await db.orm.public.KnowledgeSource.where({ id }).first();
  if (!row || row.storeId !== store.id) throw new Error("SOURCE_NOT_FOUND");
  return row;
}

export async function storeSourceViews(storeIds: string[]): Promise<KnowledgeSourceView[]> {
  if (!storeIds.length) return [];
  return sourceViews({ storeIds });
}

export async function runStoreSource(store: VectorStoreRow, id: string, actor: string): Promise<KnowledgeSourceView> {
  const row = await storeSource(store, id);
  if (row.status === "running" || row.status === "queued") throw new Error("SOURCE_BUSY");
  await requestSourceRun(row.id);
  await writeAudit({
    actor,
    action: "knowledge_source.run",
    objectType: "vector_store",
    objectId: store.id,
    after: { sourceId: row.id, kind: row.kind },
  });
  return sourceView(row.id);
}

export async function deleteStoreSource(
  store: VectorStoreRow,
  id: string,
  removeDocuments: boolean,
  actor: string,
): Promise<{ id: string; removedDocuments: number }> {
  const row = await storeSource(store, id);
  const documents = removeDocuments
    ? (
        await db.orm.public.VectorStoreFile.where({ storeId: store.id, sourceId: row.id }).aggregate((aggregate) => ({
          count: aggregate.count(),
        }))
      ).count
    : 0;
  await deleteSource(row, removeDocuments);
  await writeAudit({
    actor,
    action: "knowledge_source.delete",
    objectType: "vector_store",
    objectId: store.id,
    before: { sourceId: row.id, kind: row.kind, name: row.name },
    after: { removeDocuments, documents },
  });
  return { id: row.id, removedDocuments: documents };
}
