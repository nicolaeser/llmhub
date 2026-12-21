import "server-only";
import db from "@/lib/db/prisma";
import type { ResultType } from "@/lib/db/types";
import { companyOf, inCompany } from "@/lib/auth/scope";
import { assertModelRoles } from "@/lib/models/aliases";
import { writeAudit } from "@/lib/audit";
import { deleteObject } from "@/lib/gateway/storage/objects";
import { chunkSettings } from "@/lib/rag/chunking";
import { knowledgeSettings } from "@/lib/rag/access";
import { addManualDocument } from "@/lib/rag/documents";
import { documentView, placedFolder } from "@/lib/rag/folders";
import { mbToBytes, storeLimitMb } from "@/lib/rag/limits";
import { scopeOf } from "@/lib/rag/scope";
import {
  consoleFileOwner,
  createVectorStore,
  deleteVectorStore,
  detachFile,
  emptyCounts,
  storeStatus,
  storeUsage,
  updateVectorStore,
  vectorDefaults,
} from "@/lib/rag/stores";
import type { z } from "zod";
import type { companyStoreSchema, updateCompanyStoreSchema } from "@/schemas/rag";
import type { AuthenticatedSession } from "@/types/auth";
import type { KnowledgeDocumentView, KnowledgeSettings } from "@/types/knowledge";
import type { VectorStoreRow, VectorStoreView } from "@/types/rag";

const MAX_FILENAME = 255;

function storesWithNames() {
  return db.orm.public.VectorStore.include("org", (org) => org.select("alias"))
    .include("project", (project) => project.select("alias"))
    .include("member", (member) => member.select("name"))
    .include("user", (user) => user.select("username"));
}

type StoreWithNames = ResultType<ReturnType<typeof storesWithNames>>;

export function visibleStores(session: AuthenticatedSession): { orgId?: string } {
  const company = companyOf(session);
  return company ? { orgId: company } : {};
}

function toView(
  row: StoreWithNames,
  usage: Awaited<ReturnType<typeof storeUsage>>,
  settings: KnowledgeSettings,
  active: Map<string, number>,
): VectorStoreView {
  const stats = usage.get(row.id) ?? { counts: emptyCounts(), usageBytes: 0, storageBytes: 0 };
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    scope: scopeOf(row),
    orgId: row.orgId,
    orgName: row.org?.alias ?? "",
    projectId: row.projectId,
    projectName: row.project?.alias ?? "",
    memberId: row.memberId,
    memberName: row.member?.name ?? "",
    userId: row.userId,
    userName: row.user?.username ?? "",
    embeddingModel: row.embeddingModel,
    embeddingDimensions: row.dimensions || row.embeddingDimensions,
    rerankModel: row.rerankModel,
    ocrModel: row.ocrModel,
    chunkMaxTokens: row.chunkMaxTokens,
    chunkOverlapTokens: row.chunkOverlapTokens,
    status: storeStatus(row, stats.counts),
    fileCounts: stats.counts,
    usageBytes: stats.usageBytes,
    storageBytes: stats.storageBytes,
    storageLimitMb: row.storageLimitMb,
    storageLimitBytes: mbToBytes(storeLimitMb(row, settings)),
    activeSources: active.get(row.id) ?? 0,
    expiresAfterDays: row.expiresAfterDays,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    lastActiveAt: row.lastActiveAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

async function views(rows: StoreWithNames[]): Promise<VectorStoreView[]> {
  const ids = rows.map((row) => row.id);
  const [usage, settings, active] = await Promise.all([storeUsage(ids), knowledgeSettings(), activeSources(ids)]);
  return rows.map((row) => toView(row, usage, settings, active));
}

async function activeSources(ids: string[]): Promise<Map<string, number>> {
  if (!ids.length) return new Map();
  const rows = await db.orm.public.KnowledgeSource.where((source) => source.storeId.in(ids))
    .where((source) => source.status.in(["queued", "running"]))
    .groupBy("storeId")
    .aggregate((aggregate) => ({ count: aggregate.count() }));
  return new Map(rows.map((row) => [row.storeId, row.count]));
}

export async function storeViews(session: AuthenticatedSession, ids: string[]): Promise<VectorStoreView[]> {
  if (!ids.length) return [];
  const rows = await storesWithNames()
    .where(visibleStores(session))
    .where((store) => store.id.in(ids))
    .all();
  return views(rows);
}

export async function viewOf(id: string): Promise<VectorStoreView> {
  const row = await storesWithNames().where({ id }).firstOrThrow();
  return (await views([row]))[0]!;
}

export async function visibleStore(session: AuthenticatedSession, id: string): Promise<VectorStoreRow> {
  const row = id ? await db.orm.public.VectorStore.where({ id }).first() : null;
  if (!row || !inCompany(session, row.orgId)) throw new Error("NOT_FOUND");
  return row;
}

export async function consoleStoreView(session: AuthenticatedSession, id: string): Promise<VectorStoreView> {
  return viewOf((await visibleStore(session, id)).id);
}

export async function listConsoleStores(session: AuthenticatedSession) {
  const company = companyOf(session);
  const [rows, companies, projects, defaults] = await Promise.all([
    storesWithNames()
      .where(visibleStores(session))
      .orderBy((store) => store.createdAt.desc())
      .limit(1000)
      .all(),
    db.orm.public.Organization.where(company ? { id: company } : {})
      .select("id", "alias")
      .orderBy((org) => org.alias.asc())
      .all(),
    db.orm.public.Project.where((project) => (company ? project.orgId.eq(company) : project.orgId.isNotNull()))
      .select("id", "alias", "orgId")
      .orderBy((project) => project.alias.asc())
      .all(),
    vectorDefaults(),
  ]);
  return {
    stores: await views(rows),
    companies,
    projects: projects.map((project) => ({ id: project.id, alias: project.alias, orgId: project.orgId ?? "" })),
    defaults,
  };
}

export async function createConsoleStore(
  session: AuthenticatedSession,
  input: z.infer<typeof companyStoreSchema> & { projectId: string | null },
): Promise<VectorStoreView> {
  if (!inCompany(session, input.orgId)) throw new Error("FORBIDDEN");
  const org = await db.orm.public.Organization.where({ id: input.orgId }).select("id").first();
  if (!org) throw new Error("ORG_NOT_FOUND");
  if (input.projectId) {
    const project = await db.orm.public.Project.where({ id: input.projectId }).select("orgId").first();
    if (!project || project.orgId !== input.orgId) throw new Error("PROJECT_NOT_FOUND");
  }
  const defaults = await vectorDefaults();
  const embeddingModel = input.embeddingModel || defaults.embedding_model;
  if (!embeddingModel) throw new Error("EMBEDDING_MODEL_REQUIRED");
  await assertModelRoles([
    { alias: embeddingModel, role: "embedding" },
    { alias: input.rerankModel, role: "rerank" },
    { alias: input.ocrModel, role: "ocr" },
  ]);
  const chunk = chunkSettings(null, { maxTokens: input.chunkMaxTokens, overlapTokens: input.chunkOverlapTokens });
  const row = await createVectorStore({
    owner: { orgId: input.orgId, projectId: input.projectId, memberId: null, userId: null },
    createdBy: session.user.id,
    name: input.name,
    description: input.description,
    embeddingModel,
    embeddingDimensions: input.embeddingDimensions || (input.embeddingModel ? 0 : defaults.embedding_dimensions),
    rerankModel: input.rerankModel,
    ocrModel: input.ocrModel,
    chunk,
    metadata: {},
    expiresAfterDays: input.expiresAfterDays,
    storageLimitMb: input.storageLimitMb,
  });
  await writeAudit({
    actor: session.user.id,
    action: "vector_store.create",
    objectType: "vector_store",
    objectId: row.id,
    after: { name: row.name, orgId: row.orgId, projectId: row.projectId, embeddingModel: row.embeddingModel },
  });
  return viewOf(row.id);
}

export async function updateConsoleStore(
  session: AuthenticatedSession,
  input: z.infer<typeof updateCompanyStoreSchema>,
): Promise<VectorStoreView> {
  const row = await visibleStore(session, input.id);
  await assertModelRoles([
    { alias: input.rerankModel === row.rerankModel ? "" : input.rerankModel, role: "rerank" },
    { alias: input.ocrModel === row.ocrModel ? "" : input.ocrModel, role: "ocr" },
  ]);
  await updateVectorStore(row, {
    name: input.name,
    description: input.description,
    rerankModel: input.rerankModel,
    ocrModel: input.ocrModel,
    expiresAfterDays: input.expiresAfterDays,
    storageLimitMb: input.storageLimitMb,
  });
  await writeAudit({
    actor: session.user.id,
    action: "vector_store.update",
    objectType: "vector_store",
    objectId: row.id,
    before: {
      name: row.name,
      rerankModel: row.rerankModel,
      ocrModel: row.ocrModel,
      expiresAfterDays: row.expiresAfterDays,
      storageLimitMb: row.storageLimitMb,
    },
    after: input,
  });
  return viewOf(row.id);
}

export async function deleteConsoleStore(session: AuthenticatedSession, id: string): Promise<string> {
  const row = await visibleStore(session, id);
  const uploads = await db.orm.public.StoredObject.where({ owner: consoleFileOwner(row.id) })
    .select("id")
    .all();
  await deleteVectorStore(row.id);
  for (const upload of uploads) await deleteObject(upload.id, consoleFileOwner(row.id));
  await writeAudit({
    actor: session.user.id,
    action: "vector_store.delete",
    objectType: "vector_store",
    objectId: row.id,
    before: { name: row.name, orgId: row.orgId, projectId: row.projectId, memberId: row.memberId, userId: row.userId },
  });
  return row.id;
}

export async function uploadConsoleFile(
  session: AuthenticatedSession,
  storeId: string,
  upload: { filename: string; contentType: string; payload: Uint8Array; folderId?: string | null },
): Promise<{ store: VectorStoreView; document: KnowledgeDocumentView }> {
  const row = await visibleStore(session, storeId);
  const folderId = await placedFolder(row.id, upload.folderId ?? null);
  const filename = upload.filename.slice(0, MAX_FILENAME);
  const file = await addManualDocument({
    store: row,
    origin: "file",
    filename,
    title: filename,
    contentType: upload.contentType,
    payload: upload.payload,
    folderId,
    createdBy: session.user.id,
  });
  await writeAudit({
    actor: session.user.id,
    action: "vector_store.file_add",
    objectType: "vector_store",
    objectId: row.id,
    after: { fileId: file.fileId, filename, bytes: upload.payload.byteLength, folderId },
  });
  return { store: await viewOf(row.id), document: await documentView(row.id, file.fileId) };
}

export async function removeConsoleFile(session: AuthenticatedSession, storeId: string, fileId: string): Promise<VectorStoreView> {
  const row = await visibleStore(session, storeId);
  if (!(await detachFile(row.id, fileId))) throw new Error("NOT_FOUND");
  await deleteObject(fileId, consoleFileOwner(row.id));
  await writeAudit({
    actor: session.user.id,
    action: "vector_store.file_remove",
    objectType: "vector_store",
    objectId: row.id,
    before: { fileId },
  });
  return viewOf(row.id);
}
