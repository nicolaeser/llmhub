import "server-only";

import { createHash } from "node:crypto";
import prisma from "@/lib/db/prisma";
import { deleteObject, putObject } from "@/lib/gateway/storage/objects";
import { chunkSettings } from "@/lib/rag/chunking";
import { kickIngest } from "@/lib/rag/ingest";
import { assertStorageRoom } from "@/lib/rag/limits";
import { attachFiles, consoleFileOwner, detachFile, touchStoreIds } from "@/lib/rag/stores";
import type { IngestSnapshot, VectorStoreFileRow, VectorStoreRow } from "@/types/rag";
import type {
  KnowledgeSourceRow,
  ManualDocumentInput,
  SourceDocumentInput,
  SourceDocumentOutcome,
} from "@/types/knowledge";

export function contentHashOf(payload: Uint8Array): string {
  return createHash("sha256").update(payload).digest("hex");
}

export function storeSnapshot(store: Pick<VectorStoreRow, "id" | "orgId">, actor: string): IngestSnapshot {
  return { kind: "store", storeId: store.id, orgId: store.orgId ?? "", actor };
}

async function storeDocument(input: {
  store: VectorStoreRow;
  filename: string;
  contentType: string;
  payload: Uint8Array;
  actor: string;
  document: NonNullable<Parameters<typeof attachFiles>[0]["files"][number]["document"]>;
}): Promise<VectorStoreFileRow> {
  await assertStorageRoom(input.store, input.payload.byteLength, input.document.createdBy || input.actor);
  const owner = consoleFileOwner(input.store.id);
  const stored = await putObject({
    kind: "file",
    owner,
    filename: input.filename,
    purpose: "assistants",
    contentType: input.contentType,
    payload: input.payload,
  });
  const rows = await attachFiles({
    store: input.store,
    fileOwner: owner,
    snapshot: storeSnapshot(input.store, input.actor),
    files: [
      {
        fileId: stored.id,
        chunk: chunkSettings(null, {
          maxTokens: input.store.chunkMaxTokens,
          overlapTokens: input.store.chunkOverlapTokens,
        }),
        attributes: {},
        document: { ...input.document, contentHash: contentHashOf(input.payload) },
      },
    ],
    batchId: "",
  });
  kickIngest();
  return rows[0]!;
}

export async function removeDocuments(storeId: string, fileIds: string[]): Promise<number> {
  let removed = 0;
  for (const fileId of fileIds) {
    if (!(await detachFile(storeId, fileId))) continue;
    await deleteObject(fileId, consoleFileOwner(storeId));
    removed += 1;
  }
  if (removed) await touchStoreIds([storeId]);
  return removed;
}

export async function addManualDocument(input: ManualDocumentInput): Promise<VectorStoreFileRow> {
  const row = await storeDocument({
    store: input.store,
    filename: input.filename,
    contentType: input.contentType,
    payload: input.payload,
    actor: input.createdBy,
    document: {
      folderId: input.folderId,
      sourceId: null,
      origin: input.origin,
      externalId: "",
      title: input.title,
      remoteVersion: "",
      createdBy: input.createdBy,
    },
  });
  if (input.replaceFileId && input.replaceFileId !== row.fileId) {
    await removeDocuments(input.store.id, [input.replaceFileId]);
  }
  return row;
}

export async function knownSourceDocuments(
  sourceId: string,
): Promise<Map<string, { fileId: string; remoteVersion: string; contentHash: string }>> {
  const rows = await prisma.vectorStoreFile.findMany({
    where: { sourceId },
    select: { fileId: true, externalId: true, remoteVersion: true, contentHash: true },
  });
  return new Map(
    rows.map((row) => [
      row.externalId,
      { fileId: row.fileId, remoteVersion: row.remoteVersion, contentHash: row.contentHash },
    ]),
  );
}

export async function upsertSourceDocument(
  store: VectorStoreRow,
  source: Pick<KnowledgeSourceRow, "id" | "kind" | "folderId" | "createdBy">,
  document: SourceDocumentInput,
): Promise<SourceDocumentOutcome> {
  const existing = await prisma.vectorStoreFile.findFirst({
    where: { storeId: store.id, sourceId: source.id, externalId: document.externalId },
    select: { fileId: true, contentHash: true, status: true, folderId: true },
  });
  const hash = contentHashOf(document.payload);
  if (existing && existing.contentHash === hash && existing.status !== "failed") {
    await prisma.vectorStoreFile.updateMany({
      where: { storeId: store.id, fileId: existing.fileId },
      data: { remoteVersion: document.remoteVersion, title: document.title },
    });
    return "unchanged";
  }
  await storeDocument({
    store,
    filename: document.filename,
    contentType: document.contentType,
    payload: document.payload,
    actor: source.createdBy,
    document: {
      folderId: document.folderId === undefined ? (existing?.folderId ?? source.folderId) : document.folderId,
      sourceId: source.id,
      origin: source.kind === "crawl" ? "url" : "sync",
      externalId: document.externalId,
      title: document.title,
      remoteVersion: document.remoteVersion,
      createdBy: source.createdBy,
    },
  });
  if (!existing) return "added";
  await removeDocuments(store.id, [existing.fileId]);
  return "updated";
}

export async function removeSourceDocuments(storeId: string, sourceId: string, externalIds: string[]): Promise<number> {
  if (!externalIds.length) return 0;
  const rows = await prisma.vectorStoreFile.findMany({
    where: { storeId, sourceId, externalId: { in: externalIds } },
    select: { fileId: true },
  });
  return removeDocuments(
    storeId,
    rows.map((row) => row.fileId),
  );
}

export async function removeAllSourceDocuments(storeId: string, sourceId: string): Promise<number> {
  const rows = await prisma.vectorStoreFile.findMany({ where: { storeId, sourceId }, select: { fileId: true } });
  return removeDocuments(
    storeId,
    rows.map((row) => row.fileId),
  );
}
