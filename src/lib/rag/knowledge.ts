import "server-only";

import { featureModelChoices } from "@/lib/models/aliases";
import { requirePermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { companyOf } from "@/lib/auth/scope";
import { writeAudit } from "@/lib/audit";
import { MAX_UPLOAD_BYTES } from "@/lib/http/api";
import { ApiProblem } from "@/lib/http/problem";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { knowledgeSettings, requireKnowledge, requireKnowledgeGovernance, sessionKnowledgeAccess } from "@/lib/rag/access";
import {
  consoleStoreView,
  createConsoleStore,
  deleteConsoleStore,
  listConsoleStores,
  removeConsoleFile,
  storeViews,
  updateConsoleStore,
  uploadConsoleFile,
  viewOf,
  visibleStore,
} from "@/lib/rag/console";
import { removeDocuments } from "@/lib/rag/documents";
import {
  createFolder,
  deleteFolder,
  listDocuments,
  listFolders,
  moveDocuments,
  moveFolder,
  readTextDocument,
  renameFolder,
  saveTextDocument,
  storeDocumentIds,
} from "@/lib/rag/folders";
import { knowledgeAccessView, saveKnowledgePolicy, saveKnowledgeSettings } from "@/lib/rag/governance";
import { storageUsage } from "@/lib/rag/limits";
import { deleteStoreSource, runStoreSource, storeSourceViews } from "@/lib/rag/source-console";
import { vectorHealth } from "@/lib/rag/vector-index";
import { vectorDefaults } from "@/lib/rag/stores";
import {
  activitySchema,
  companyStoreSchema,
  createFolderSchema,
  deleteSourceSchema,
  documentRefSchema,
  folderRefSchema,
  knowledgePolicySchema,
  knowledgeSettingsSchema,
  moveDocumentsSchema,
  moveFolderSchema,
  removeDocumentsSchema,
  renameFolderSchema,
  sourceRefSchema,
  textDocumentSchema,
  updateCompanyStoreSchema,
} from "@/schemas/rag";
import type { ZodType } from "zod";
import type { KnowledgeActivity, KnowledgeStoreDetail, VectorHealth } from "@/types/knowledge";
import type { KnowledgeView } from "@/types/rag";

function parseInput<T>(schema: ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  return parsed.data;
}

const MAX_FOLDER_ID = 200;

function folderOf(value: FormDataEntryValue | null): string | null {
  return typeof value === "string" && value && value.length <= MAX_FOLDER_ID ? value : null;
}

function idOf(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("MISSING_ID");
  return value;
}

async function healthOrNull(): Promise<VectorHealth | null> {
  try {
    return await vectorHealth();
  } catch (err) {
    logger.warn("rag.vector_health_failed", errorFields(err));
    return null;
  }
}

export async function loadKnowledge(): Promise<KnowledgeView> {
  const session = await requirePermission(PERMISSIONS.KNOWLEDGE_READ);
  const canManage = hasPerm(session.permissions, PERMISSIONS.KNOWLEDGE_MANAGE);
  const [access, settings] = await Promise.all([sessionKnowledgeAccess(session), knowledgeSettings()]);
  const base = {
    canManage,
    canTestModels: canManage && !companyOf(session) && hasPerm(session.permissions, PERMISSIONS.SETTINGS_MANAGE),
    canOpenCatalog: canManage && !companyOf(session) && hasPerm(session.permissions, PERMISSIONS.MODELS_MANAGE),
    maxUploadBytes: MAX_UPLOAD_BYTES,
    access,
    settings,
  };
  if (!access.enabled) {
    return {
      ...base,
      stores: [],
      companies: [],
      projects: [],
      defaults: { embedding_model: "", embedding_dimensions: 0, ocr_model: "", rerank_model: "" },
      models: [],
      vectorHealth: null,
      usage: { global: { usedBytes: 0, limitBytes: null }, company: null, user: null },
      canManage: false,
    };
  }
  const [data, models, health, usage] = await Promise.all([
    listConsoleStores(session),
    canManage ? featureModelChoices() : [],
    healthOrNull(),
    storageUsage(session),
  ]);
  return { ...base, ...data, models, vectorHealth: health, usage };
}

export async function listKnowledgeModels() {
  await requireKnowledge("manage");
  return { models: await featureModelChoices() };
}

export async function createKnowledge(raw: unknown) {
  const session = await requireKnowledge("manage");
  const input = parseInput(companyStoreSchema, raw);
  return { store: await createConsoleStore(session, input) };
}

export async function updateKnowledge(raw: unknown) {
  const session = await requireKnowledge("manage");
  const input = parseInput(updateCompanyStoreSchema, raw);
  return { store: await updateConsoleStore(session, input) };
}

export async function deleteKnowledge(id: unknown) {
  const session = await requireKnowledge("manage");
  return { id: await deleteConsoleStore(session, idOf(id)) };
}

export async function loadKnowledgeStore(id: unknown, withSetup = true) {
  const session = await requireKnowledge("read");
  const store = await visibleStore(session, idOf(id));
  const canManage = hasPerm(session.permissions, PERMISSIONS.KNOWLEDGE_MANAGE);
  const setup = withSetup && canManage;
  const [view, folders, listing, sources, models, health, defaults, settings] = await Promise.all([
    viewOf(store.id),
    listFolders(store.id),
    listDocuments(store.id),
    storeSourceViews([store.id]),
    setup ? featureModelChoices() : Promise.resolve([]),
    withSetup ? healthOrNull() : Promise.resolve(null),
    vectorDefaults(),
    knowledgeSettings(),
  ]);
  const detail: KnowledgeStoreDetail = {
    storeId: store.id,
    folders,
    documents: listing.documents,
    creators: listing.creators,
    truncated: listing.truncated,
    sources,
  };
  return {
    store: view,
    detail,
    canManage,
    canTestModels: canManage && !companyOf(session) && hasPerm(session.permissions, PERMISSIONS.SETTINGS_MANAGE),
    maxUploadBytes: MAX_UPLOAD_BYTES,
    vectorHealth: health,
    models,
    defaults,
    storeLimitMb: settings.store_limit_mb,
  };
}

export async function loadKnowledgeActivity(raw: unknown): Promise<KnowledgeActivity> {
  const session = await requireKnowledge("read");
  const input = parseInput(activitySchema, raw);
  const stores = await storeViews(session, input.storeIds);
  const [sources, usage] = await Promise.all([
    storeSourceViews(stores.map((store) => store.id)),
    storageUsage(session),
  ]);
  return { stores, sources, usage };
}

export async function removeKnowledgeFile(storeId: unknown, fileId: unknown) {
  const session = await requireKnowledge("manage");
  const file = idOf(fileId);
  return { store: await removeConsoleFile(session, idOf(storeId), file), fileId: file };
}

export async function removeKnowledgeDocuments(raw: unknown) {
  const session = await requireKnowledge("manage");
  const input = parseInput(removeDocumentsSchema, raw);
  const store = await visibleStore(session, input.storeId);
  const fileIds = await storeDocumentIds(store.id, input.fileIds);
  const removed = await removeDocuments(store.id, fileIds);
  await writeAudit({
    actor: session.user.id,
    action: "vector_store.file_remove",
    objectType: "vector_store",
    objectId: store.id,
    before: { fileIds },
    after: { removed },
  });
  return { store: await viewOf(store.id), fileIds, removed };
}

export async function moveKnowledgeDocuments(raw: unknown) {
  const session = await requireKnowledge("manage");
  const input = parseInput(moveDocumentsSchema, raw);
  const store = await visibleStore(session, input.storeId);
  const moved = await moveDocuments(store, input.fileIds, input.folderId);
  await writeAudit({
    actor: session.user.id,
    action: "vector_store.file_move",
    objectType: "vector_store",
    objectId: store.id,
    after: { fileIds: input.fileIds, folderId: input.folderId, moved },
  });
  return { fileIds: input.fileIds, folderId: input.folderId, moved };
}

export async function createKnowledgeFolder(raw: unknown) {
  const session = await requireKnowledge("manage");
  const input = parseInput(createFolderSchema, raw);
  const store = await visibleStore(session, input.storeId);
  const folder = await createFolder(store, { parentId: input.parentId, name: input.name }, session.user.id);
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_folder.create",
    objectType: "vector_store",
    objectId: store.id,
    after: { folderId: folder.id, parentId: folder.parentId, name: folder.name },
  });
  return { folder };
}

export async function renameKnowledgeFolder(raw: unknown) {
  const session = await requireKnowledge("manage");
  const input = parseInput(renameFolderSchema, raw);
  const store = await visibleStore(session, input.storeId);
  const row = await renameFolder(store, input.id, input.name);
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_folder.update",
    objectType: "vector_store",
    objectId: store.id,
    after: { folderId: row.id, name: row.name },
  });
  return { folders: await listFolders(store.id) };
}

export async function moveKnowledgeFolder(raw: unknown) {
  const session = await requireKnowledge("manage");
  const input = parseInput(moveFolderSchema, raw);
  const store = await visibleStore(session, input.storeId);
  const row = await moveFolder(store, input.id, input.parentId);
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_folder.update",
    objectType: "vector_store",
    objectId: store.id,
    after: { folderId: row.id, parentId: row.parentId },
  });
  return { folders: await listFolders(store.id) };
}

export async function deleteKnowledgeFolder(raw: unknown) {
  const session = await requireKnowledge("manage");
  const input = parseInput(folderRefSchema, raw);
  const store = await visibleStore(session, input.storeId);
  const result = await deleteFolder(store, input.id);
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_folder.delete",
    objectType: "vector_store",
    objectId: store.id,
    before: { folderIds: result.folderIds },
    after: { removedDocuments: result.removed },
  });
  return { ...result, store: await viewOf(store.id) };
}

export async function readKnowledgeText(raw: unknown) {
  const session = await requireKnowledge("read");
  const input = parseInput(documentRefSchema, raw);
  const store = await visibleStore(session, input.storeId);
  return { text: await readTextDocument(store, input.fileId) };
}

export async function saveKnowledgeText(raw: unknown) {
  const session = await requireKnowledge("manage");
  const input = parseInput(textDocumentSchema, raw);
  const store = await visibleStore(session, input.storeId);
  const document = await saveTextDocument(store, input, session.user.id);
  await writeAudit({
    actor: session.user.id,
    action: input.fileId ? "vector_store.text_update" : "vector_store.text_create",
    objectType: "vector_store",
    objectId: store.id,
    after: { fileId: document.fileId, replaced: input.fileId ?? null, title: document.title, folderId: document.folderId },
  });
  return { document, replaced: input.fileId ?? null, store: await viewOf(store.id) };
}

export async function runKnowledgeSource(raw: unknown) {
  const session = await requireKnowledge("manage");
  const input = parseInput(sourceRefSchema, raw);
  const store = await visibleStore(session, input.storeId);
  return { source: await runStoreSource(store, input.id, session.user.id) };
}

export async function deleteKnowledgeSource(raw: unknown) {
  const session = await requireKnowledge("manage");
  const input = parseInput(deleteSourceSchema, raw);
  const store = await visibleStore(session, input.storeId);
  const result = await deleteStoreSource(store, input.id, input.removeDocuments, session.user.id);
  return { ...result, store: await consoleStoreView(session, store.id) };
}

export async function loadKnowledgeAccess() {
  const session = await requireKnowledgeGovernance();
  return knowledgeAccessView(session);
}

export async function updateKnowledgeSettings(raw: unknown) {
  const session = await requireKnowledgeGovernance();
  const input = parseInput(knowledgeSettingsSchema, raw);
  return { settings: await saveKnowledgeSettings(session.user.id, input) };
}

export async function updateKnowledgePolicy(raw: unknown) {
  const session = await requireKnowledgeGovernance();
  const input = parseInput(knowledgePolicySchema, raw);
  return { policy: await saveKnowledgePolicy(session.user.id, input) };
}

export async function uploadKnowledgeFile(storeId: unknown, form: FormData) {
  const session = await requireKnowledge("manage");
  const file = form.get("file");
  if (!(file instanceof File) || !file.size) throw new ApiProblem("VALIDATION", "file is required");
  if (file.size > MAX_UPLOAD_BYTES) throw new ApiProblem("PAYLOAD_TOO_LARGE");
  return uploadConsoleFile(session, idOf(storeId), {
    filename: file.name || "upload.bin",
    contentType: file.type,
    payload: new Uint8Array(await file.arrayBuffer()),
    folderId: folderOf(form.get("folderId")),
  });
}
