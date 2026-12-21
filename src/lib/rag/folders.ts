import "server-only";

import db from "@/lib/db/prisma";
import { escapeLike } from "@/lib/db/like";
import type { ResultType } from "@/lib/db/types";
import { getObject } from "@/lib/gateway/storage/objects";
import { decodeText } from "@/lib/rag/extract";
import { addManualDocument, removeDocuments } from "@/lib/rag/documents";
import { fileError, touchStoreIds } from "@/lib/rag/stores";
import type {
  DocumentOrigin,
  KnowledgeCreator,
  KnowledgeDocumentView,
  KnowledgeFolderRow,
  KnowledgeFolderView,
  TextDocumentView,
} from "@/types/knowledge";
import type { VectorFileStatus, VectorStoreRow } from "@/types/rag";

export const MAX_STORE_FOLDERS = 2000;
export const MAX_FOLDER_DEPTH = 12;
export const MAX_LISTED_DOCUMENTS = 5000;
const ORIGINS = ["file", "text", "url", "sync"] as const satisfies readonly DocumentOrigin[];
const TEXT_TYPE = "text/markdown";
const MAX_SLUG = 80;

function documents() {
  return db.orm.public.VectorStoreFile.select(
    "storeId",
    "fileId",
    "folderId",
    "sourceId",
    "origin",
    "filename",
    "title",
    "externalId",
    "status",
    "lastError",
    "bytes",
    "usageBytes",
    "chunkCount",
    "createdBy",
    "createdAt",
    "updatedAt",
  ).include("file", (file) => file.select("contentType"));
}

type DocumentRow = ResultType<ReturnType<typeof documents>>;

function originOf(value: string): DocumentOrigin {
  return ORIGINS.includes(value as DocumentOrigin) ? (value as DocumentOrigin) : "file";
}

export async function userNames(ids: string[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter(Boolean))];
  if (!wanted.length) return new Map();
  const users = await db.orm.public.User.where((user) => user.id.in(wanted))
    .select("id", "username")
    .all();
  return new Map(users.map((user) => [user.id, user.username]));
}

function toDocumentView(row: DocumentRow, names: Map<string, string>): KnowledgeDocumentView {
  return {
    fileId: row.fileId,
    storeId: row.storeId,
    folderId: row.folderId,
    sourceId: row.sourceId,
    origin: originOf(row.origin),
    filename: row.filename,
    title: row.title || row.filename,
    externalId: row.externalId,
    contentType: row.file?.contentType ?? "",
    status: row.status as VectorFileStatus,
    error: fileError(row.lastError),
    bytes: row.bytes,
    usageBytes: row.usageBytes,
    chunkCount: row.chunkCount,
    createdBy: row.createdBy,
    createdByName: names.get(row.createdBy) ?? "",
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function documentView(storeId: string, fileId: string): Promise<KnowledgeDocumentView> {
  const row = await documents().where({ storeId, fileId }).first();
  if (!row) throw new Error("NOT_FOUND");
  return toDocumentView(row, await userNames([row.createdBy]));
}

export async function listDocuments(
  storeId: string,
): Promise<{ documents: KnowledgeDocumentView[]; creators: KnowledgeCreator[]; truncated: boolean }> {
  const rows = await documents()
    .where({ storeId })
    .orderBy([(file) => file.updatedAt.desc(), (file) => file.fileId.asc()])
    .limit(MAX_LISTED_DOCUMENTS + 1)
    .all();
  const page = rows.slice(0, MAX_LISTED_DOCUMENTS);
  const names = await userNames(page.map((row) => row.createdBy));
  return {
    documents: page.map((row) => toDocumentView(row, names)),
    creators: [...names].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
    truncated: rows.length > MAX_LISTED_DOCUMENTS,
  };
}

function folderView(row: KnowledgeFolderRow, counts: Map<string, number>): KnowledgeFolderView {
  return {
    id: row.id,
    storeId: row.storeId,
    parentId: row.parentId,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
    documents: counts.get(row.id) ?? 0,
  };
}

export async function listFolders(storeId: string): Promise<KnowledgeFolderView[]> {
  const [rows, counts] = await Promise.all([
    db.orm.public.KnowledgeFolder.where({ storeId })
      .orderBy((folder) => folder.name.asc())
      .limit(MAX_STORE_FOLDERS)
      .all(),
    db.orm.public.VectorStoreFile.where({ storeId })
      .where((file) => file.folderId.isNotNull())
      .groupBy("folderId")
      .aggregate((aggregate) => ({ count: aggregate.count() })),
  ]);
  const byFolder = new Map(counts.map((row) => [row.folderId ?? "", row.count]));
  return rows.map((row) => folderView(row, byFolder));
}

async function storeFolders(storeId: string): Promise<KnowledgeFolderRow[]> {
  return db.orm.public.KnowledgeFolder.where({ storeId }).limit(MAX_STORE_FOLDERS).all();
}

export async function placedFolder(storeId: string, folderId: string | null): Promise<string | null> {
  if (!folderId) return null;
  const folder = await db.orm.public.KnowledgeFolder.where({ id: folderId }).select("storeId").first();
  if (!folder || folder.storeId !== storeId) throw new Error("FOLDER_NOT_FOUND");
  return folderId;
}

export function folderDepth(folders: Pick<KnowledgeFolderRow, "id" | "parentId">[], id: string | null): number {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  let depth = 0;
  let current = id ? byId.get(id) : undefined;
  const seen = new Set<string>();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    depth += 1;
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return depth;
}

export function subtreeIds(folders: Pick<KnowledgeFolderRow, "id" | "parentId">[], rootId: string): string[] {
  const children = new Map<string, string[]>();
  for (const folder of folders) {
    if (!folder.parentId) continue;
    children.set(folder.parentId, [...(children.get(folder.parentId) ?? []), folder.id]);
  }
  const out: string[] = [];
  const queue = [rootId];
  const seen = new Set<string>();
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    queue.push(...(children.get(id) ?? []));
  }
  return out;
}

function subtreeHeight(folders: Pick<KnowledgeFolderRow, "id" | "parentId">[], rootId: string): number {
  const ids = subtreeIds(folders, rootId);
  const within = folders.filter((folder) => ids.includes(folder.id));
  return Math.max(1, ...ids.map((id) => folderDepth(within, id) - folderDepth(within, rootId) + 1));
}

async function assertUniqueName(storeId: string, parentId: string | null, name: string, exceptId?: string): Promise<void> {
  const clash = await db.orm.public.KnowledgeFolder.where({ storeId, parentId })
    .where((folder) => folder.name.ilike(escapeLike(name)))
    .where((folder, { fns }) => fns.and(...(exceptId ? [folder.id.neq(exceptId)] : [])))
    .select("id")
    .first();
  if (clash) throw new Error("FOLDER_EXISTS");
}

function updatedFolder(row: KnowledgeFolderRow | null): KnowledgeFolderRow {
  if (!row) throw new Error("FOLDER_NOT_FOUND");
  return row;
}

async function storeFolder(storeId: string, id: string): Promise<KnowledgeFolderRow> {
  const row = await db.orm.public.KnowledgeFolder.where({ id }).first();
  if (!row || row.storeId !== storeId) throw new Error("FOLDER_NOT_FOUND");
  return row;
}

export async function createFolder(
  store: VectorStoreRow,
  input: { parentId: string | null; name: string },
  actor: string,
): Promise<KnowledgeFolderView> {
  const parentId = await placedFolder(store.id, input.parentId);
  const folders = await storeFolders(store.id);
  if (folders.length >= MAX_STORE_FOLDERS) throw new Error("FOLDER_LIMIT_REACHED");
  if (folderDepth(folders, parentId) + 1 > MAX_FOLDER_DEPTH) throw new Error("FOLDER_TOO_DEEP");
  await assertUniqueName(store.id, parentId, input.name);
  const row = await db.orm.public.KnowledgeFolder.create({ storeId: store.id, parentId, name: input.name, createdBy: actor });
  await touchStoreIds([store.id]);
  return folderView(row, new Map());
}

export async function renameFolder(store: VectorStoreRow, id: string, name: string): Promise<KnowledgeFolderRow> {
  const row = await storeFolder(store.id, id);
  await assertUniqueName(store.id, row.parentId, name, row.id);
  return updatedFolder(await db.orm.public.KnowledgeFolder.where({ id: row.id }).update({ name }));
}

export async function moveFolder(store: VectorStoreRow, id: string, parentId: string | null): Promise<KnowledgeFolderRow> {
  const row = await storeFolder(store.id, id);
  const target = await placedFolder(store.id, parentId);
  const folders = await storeFolders(store.id);
  if (target && subtreeIds(folders, row.id).includes(target)) throw new Error("FOLDER_CYCLE");
  if (folderDepth(folders, target) + subtreeHeight(folders, row.id) > MAX_FOLDER_DEPTH) throw new Error("FOLDER_TOO_DEEP");
  await assertUniqueName(store.id, target, row.name, row.id);
  return updatedFolder(await db.orm.public.KnowledgeFolder.where({ id: row.id }).update({ parentId: target }));
}

export async function deleteFolder(store: VectorStoreRow, id: string): Promise<{ folderIds: string[]; removed: number }> {
  const row = await storeFolder(store.id, id);
  const folderIds = subtreeIds(await storeFolders(store.id), row.id);
  const files = await db.orm.public.VectorStoreFile.where({ storeId: store.id })
    .where((file) => file.folderId.in(folderIds))
    .select("fileId")
    .all();
  const removed = await removeDocuments(
    store.id,
    files.map((file) => file.fileId),
  );
  await db.orm.public.KnowledgeFolder.where({ id: row.id, storeId: store.id }).deleteAndCount();
  return { folderIds, removed };
}

export async function moveDocuments(store: VectorStoreRow, fileIds: string[], folderId: string | null): Promise<number> {
  const target = await placedFolder(store.id, folderId);
  return db.orm.public.VectorStoreFile.where({ storeId: store.id })
    .where((file) => file.fileId.in(fileIds))
    .updateAndCount({ folderId: target });
}

export async function storeDocumentIds(storeId: string, fileIds: string[]): Promise<string[]> {
  const rows = await db.orm.public.VectorStoreFile.where({ storeId })
    .where((file) => file.fileId.in(fileIds))
    .select("fileId")
    .all();
  return rows.map((row) => row.fileId);
}

export function textFilename(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG);
  return `${slug || "text"}.md`;
}

async function textRow(storeId: string, fileId: string) {
  const row = await db.orm.public.VectorStoreFile.where({ storeId, fileId })
    .select("fileId", "origin", "title", "folderId", "createdBy")
    .first();
  if (!row) throw new Error("NOT_FOUND");
  if (row.origin !== "text") throw new Error("NOT_TEXT_DOCUMENT");
  return row;
}

export async function readTextDocument(store: VectorStoreRow, fileId: string): Promise<TextDocumentView> {
  const row = await textRow(store.id, fileId);
  const object = await getObject(row.fileId);
  if (!object?.payload) throw new Error("NOT_FOUND");
  return { fileId: row.fileId, title: row.title, folderId: row.folderId, content: decodeText(object.payload) ?? "" };
}

export async function saveTextDocument(
  store: VectorStoreRow,
  input: { title: string; content: string; folderId: string | null; fileId?: string },
  actor: string,
): Promise<KnowledgeDocumentView> {
  const folderId = await placedFolder(store.id, input.folderId);
  const previous = input.fileId ? await textRow(store.id, input.fileId) : null;
  const row = await addManualDocument({
    store,
    origin: "text",
    filename: textFilename(input.title),
    title: input.title,
    contentType: TEXT_TYPE,
    payload: new TextEncoder().encode(input.content),
    folderId,
    createdBy: previous?.createdBy || actor,
    ...(previous ? { replaceFileId: previous.fileId } : {}),
  });
  return documentView(store.id, row.fileId);
}
