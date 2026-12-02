import "server-only";
import { randomInt } from "node:crypto";
import db from "@/lib/db/prisma";
import { prefixPattern } from "@/lib/db/like";
import { atomic } from "@/lib/db/sql";
import type { RowInput } from "@/lib/db/types";
import { asRecord, asStringMap, newId } from "@/lib/gateway/core";
import { GateError } from "@/lib/gateway/errors";
import { deleteObject } from "@/lib/gateway/storage/objects";
import { keyPrincipal, sessionPrincipal } from "@/lib/gateway/access/principal";
import { getEnterprise, normalizeVectorDefaults } from "@/lib/settings/enterprise";
import { chunkingJson } from "@/lib/rag/chunking";
import { attributesOf } from "@/lib/rag/filters";
import { evictFiles, evictStore } from "@/lib/rag/index-cache";
import { dropFileVectors, dropStoreVectors } from "@/lib/rag/vector-index";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { ownsStore, readableStores, readsStore, scopeOf, storeIn } from "@/lib/rag/scope";
import { assertKnowledgeEnabled } from "@/lib/rag/access";
import type { JsonMap, Principal } from "@/types/gateway";
import type { VirtualKeyView } from "@/types/keys";
import type {
  Attributes,
  ChunkSettings,
  FileAttachRequest,
  FileCounts,
  IngestSnapshot,
  ListQuery,
  StoreUsage,
  VectorFileError,
  VectorFileStatus,
  VectorStoreDefaults,
  VectorStoreFileRow,
  VectorStoreOwner,
  VectorStoreRow,
  VectorStoreStatus,
} from "@/types/rag";

export const STORE_PREFIX = "vs_";
export const BATCH_PREFIX = "vsfb_";
export const MAX_STORE_FILES = 10_000;
const DAY_MS = 86_400_000;
const FILE_STATUSES = ["in_progress", "completed", "failed", "cancelled"] as const;

export function unixSeconds(date: Date | null | undefined): number | null {
  return date ? Math.floor(date.getTime() / 1000) : null;
}

export async function vectorDefaults(): Promise<VectorStoreDefaults> {
  return (await getEnterprise()).vector_stores ?? normalizeVectorDefaults({});
}

export function emptyCounts(): FileCounts {
  return { in_progress: 0, completed: 0, failed: 0, cancelled: 0, total: 0 };
}

export async function storeUsage(ids: string[]): Promise<Map<string, StoreUsage>> {
  const out = new Map<string, StoreUsage>(ids.map((id) => [id, { counts: emptyCounts(), usageBytes: 0, storageBytes: 0 }]));
  if (!ids.length) return out;
  const rows = await db.orm.public.VectorStoreFile.where((file) => file.storeId.in(ids))
    .groupBy("storeId", "status")
    .aggregate((aggregate) => ({
      count: aggregate.count(),
      usageBytes: aggregate.sum("usageBytes"),
      bytes: aggregate.sum("bytes"),
    }));
  for (const row of rows) {
    const usage = out.get(row.storeId);
    if (!usage) continue;
    const status = row.status as VectorFileStatus;
    if (FILE_STATUSES.includes(status)) usage.counts[status] += row.count;
    usage.counts.total += row.count;
    usage.usageBytes += row.usageBytes ?? 0;
    usage.storageBytes += (row.usageBytes ?? 0) + (row.bytes ?? 0);
  }
  return out;
}

export function storeStatus(row: Pick<VectorStoreRow, "expiresAt">, counts: FileCounts, now = new Date()): VectorStoreStatus {
  if (row.expiresAt && row.expiresAt <= now) return "expired";
  return counts.in_progress > 0 ? "in_progress" : "completed";
}

export function expiresAtOf(days: number | null | undefined, from: Date): Date | null {
  return days ? new Date(from.getTime() + days * DAY_MS) : null;
}

export function storeJson(row: VectorStoreRow, usage: StoreUsage | undefined): JsonMap {
  const counts = usage?.counts ?? emptyCounts();
  return {
    id: row.id,
    object: "vector_store",
    created_at: unixSeconds(row.createdAt),
    name: row.name,
    description: row.description || null,
    usage_bytes: usage?.usageBytes ?? 0,
    file_counts: counts,
    status: storeStatus(row, counts),
    expires_after: row.expiresAfterDays ? { anchor: "last_active_at", days: row.expiresAfterDays } : null,
    expires_at: unixSeconds(row.expiresAt),
    last_active_at: unixSeconds(row.lastActiveAt),
    metadata: asStringMap(row.metadata),
    scope: scopeOf(row),
    embedding_model: row.embeddingModel,
    embedding_dimensions: row.dimensions || row.embeddingDimensions || null,
    rerank_model: row.rerankModel || null,
    ocr_model: row.ocrModel || null,
    chunking_strategy: chunkingJson({ maxTokens: row.chunkMaxTokens, overlapTokens: row.chunkOverlapTokens }),
  };
}

export async function storesJson(rows: VectorStoreRow[]): Promise<JsonMap[]> {
  const usage = await storeUsage(rows.map((row) => row.id));
  return rows.map((row) => storeJson(row, usage.get(row.id)));
}

export function fileError(value: unknown): VectorFileError | null {
  const rec = asRecord(value);
  if (!rec || typeof rec.code !== "string") return null;
  return { code: rec.code as VectorFileError["code"], message: typeof rec.message === "string" ? rec.message : "" };
}

export function fileJson(row: VectorStoreFileRow): JsonMap {
  return {
    id: row.fileId,
    object: "vector_store.file",
    usage_bytes: row.usageBytes,
    created_at: unixSeconds(row.createdAt),
    vector_store_id: row.storeId,
    status: row.status,
    last_error: fileError(row.lastError),
    chunking_strategy: chunkingJson({ maxTokens: row.chunkMaxTokens, overlapTokens: row.chunkOverlapTokens }),
    attributes: attributesOf(row.attributes),
  };
}

function notFound(id: string): GateError {
  return new GateError(404, "not_found", `vector store ${id} not found`, { param: "vector_store_id" });
}

export async function readableStore(principal: Principal, id: string): Promise<VectorStoreRow> {
  await assertKnowledgeEnabled(principal.orgId || null);
  const row = await db.orm.public.VectorStore.where({ id }).first();
  if (!row || !readsStore(principal, row)) throw notFound(id);
  await assertKnowledgeEnabled(row.orgId);
  return row;
}

export async function writableStore(principal: Principal, id: string): Promise<VectorStoreRow> {
  const row = await readableStore(principal, id);
  if (!ownsStore(principal, row)) {
    throw new GateError(403, "permission_denied", "company vector stores are read-only for API keys; manage them in the console");
  }
  return row;
}

export function usableStore(row: VectorStoreRow): VectorStoreRow {
  if (row.expiresAt && row.expiresAt <= new Date()) {
    throw new GateError(400, "invalid_request", `vector store ${row.id} has expired`, { param: "vector_store_id" });
  }
  return row;
}

export async function createVectorStore(input: {
  owner: VectorStoreOwner;
  createdBy: string;
  name: string;
  description: string;
  embeddingModel: string;
  embeddingDimensions: number;
  rerankModel: string;
  ocrModel: string;
  chunk: Pick<ChunkSettings, "maxTokens" | "overlapTokens">;
  metadata: Record<string, string>;
  expiresAfterDays: number | null;
  storageLimitMb?: number | null;
}): Promise<VectorStoreRow> {
  const now = new Date();
  return db.orm.public.VectorStore.create({
    id: `${STORE_PREFIX}${newId(12)}`,
    ...input.owner,
    createdBy: input.createdBy,
    name: input.name,
    description: input.description,
    embeddingModel: input.embeddingModel,
    embeddingDimensions: input.embeddingDimensions,
    rerankModel: input.rerankModel,
    ocrModel: input.ocrModel,
    chunkMaxTokens: input.chunk.maxTokens,
    chunkOverlapTokens: input.chunk.overlapTokens,
    metadata: input.metadata,
    expiresAfterDays: input.expiresAfterDays,
    expiresAt: expiresAtOf(input.expiresAfterDays, now),
    lastActiveAt: now,
    storageLimitMb: input.storageLimitMb ?? null,
  });
}

export async function updateVectorStore(
  row: VectorStoreRow,
  patch: {
    name?: string;
    description?: string;
    metadata?: Record<string, string>;
    expiresAfterDays?: number | null;
    rerankModel?: string;
    ocrModel?: string;
    storageLimitMb?: number | null;
  },
  now = new Date(),
): Promise<VectorStoreRow> {
  const data: { -readonly [K in keyof RowInput<"VectorStore">]?: RowInput<"VectorStore">[K] } = {};
  if (patch.storageLimitMb !== undefined) data.storageLimitMb = patch.storageLimitMb;
  if (patch.name !== undefined) data.name = patch.name;
  if (patch.description !== undefined) data.description = patch.description;
  if (patch.metadata !== undefined) data.metadata = patch.metadata;
  if (patch.rerankModel !== undefined) data.rerankModel = patch.rerankModel;
  if (patch.ocrModel !== undefined) data.ocrModel = patch.ocrModel;
  if (patch.expiresAfterDays !== undefined && patch.expiresAfterDays !== row.expiresAfterDays) {
    data.expiresAfterDays = patch.expiresAfterDays;
    data.expiresAt = expiresAtOf(patch.expiresAfterDays, now);
    data.lastActiveAt = now;
  }
  if (!Object.keys(data).length) return row;
  const updated = await db.orm.public.VectorStore.where({ id: row.id }).update(data);
  if (!updated) throw notFound(row.id);
  return updated;
}

export async function deleteVectorStore(id: string): Promise<boolean> {
  const deleted = await db.orm.public.VectorStore.where({ id }).deleteAndCount();
  evictStore(id);
  await dropStoreVectors(id).catch((err) => logger.warn("rag.vector_drop_failed", { storeId: id, ...errorFields(err) }));
  return deleted > 0;
}

export async function touchStores(rows: Pick<VectorStoreRow, "id" | "expiresAfterDays">[]): Promise<void> {
  const now = new Date();
  await Promise.all(
    rows.map((row) =>
      db.orm.public.VectorStore.where({ id: row.id }).updateAndCount({
        lastActiveAt: now,
        expiresAt: expiresAtOf(row.expiresAfterDays, now),
      }),
    ),
  );
}

export async function touchStoreIds(ids: string[]): Promise<void> {
  if (!ids.length) return;
  const rows = await db.orm.public.VectorStore.where((store) => store.id.in(ids))
    .select("id", "expiresAfterDays")
    .all();
  await touchStores(rows);
}

export function listQuery(url: URL): ListQuery {
  const limit = Math.min(100, Math.max(1, Math.trunc(Number(url.searchParams.get("limit"))) || 20));
  return {
    limit,
    order: url.searchParams.get("order") === "asc" ? "asc" : "desc",
    after: url.searchParams.get("after") || null,
    before: url.searchParams.get("before") || null,
  };
}

function listPage(data: JsonMap[], hasMore: boolean): JsonMap {
  return {
    object: "list",
    data,
    first_id: data[0]?.id ?? null,
    last_id: data.at(-1)?.id ?? null,
    has_more: hasMore,
  };
}

function flip(order: "asc" | "desc"): "asc" | "desc" {
  return order === "asc" ? "desc" : "asc";
}

export async function listStores(principal: Principal, query: ListQuery): Promise<JsonMap> {
  await assertKnowledgeEnabled(principal.orgId || null);
  const backwards = Boolean(query.before && !query.after);
  const order = backwards ? flip(query.order) : query.order;
  const cursor = query.after ?? query.before;
  const anchor = cursor ? await db.orm.public.VectorStore.where({ id: cursor }).select("createdAt").first() : null;
  const rows =
    cursor && !anchor
      ? []
      : await db.orm.public.VectorStore.where((store, { fns }) => storeIn(fns, store, readableStores(principal)))
          .orderBy([(store) => store.createdAt[order](), (store) => store.id[order]()])
          .cursor(cursor && anchor ? { createdAt: anchor.createdAt, id: cursor } : {})
          .limit(query.limit + 1)
          .all();
  const page = rows.slice(0, query.limit);
  if (backwards) page.reverse();
  return listPage(await storesJson(page), rows.length > query.limit);
}

export async function listStoreFiles(
  storeId: string,
  query: ListQuery & { status: string | null; batchId?: string },
): Promise<JsonMap> {
  const backwards = Boolean(query.before && !query.after);
  const order = backwards ? flip(query.order) : query.order;
  const cursor = query.after ?? query.before;
  const anchor = cursor ? await db.orm.public.VectorStoreFile.where({ storeId, fileId: cursor }).select("createdAt").first() : null;
  const rows =
    cursor && !anchor
      ? []
      : await db.orm.public.VectorStoreFile.where({ storeId, status: query.status || undefined, batchId: query.batchId || undefined })
          .orderBy([(file) => file.createdAt[order](), (file) => file.fileId[order]()])
          .cursor(cursor && anchor ? { createdAt: anchor.createdAt, fileId: cursor } : {})
          .limit(query.limit + 1)
          .all();
  const page = rows.slice(0, query.limit);
  if (backwards) page.reverse();
  return listPage(page.map(fileJson), rows.length > query.limit);
}

export function ingestSnapshot(principal: Principal): IngestSnapshot {
  if (principal.key?.token_id) return { kind: "key", keyId: principal.key.token_id };
  return { kind: "user", userId: principal.userId, orgId: principal.orgId, actor: principal.actor };
}

type PrincipalStore = Pick<VectorStoreRow, "id" | "orgId" | "projectId" | "memberId" | "userId">;

function companyStore(store: PrincipalStore): boolean {
  return Boolean(store.orgId) && !store.memberId && !store.userId;
}

function projectKey(project: { id: string; orgId: string | null; teamId: string | null }): VirtualKeyView {
  return {
    token_id: "",
    key_name: "",
    key_alias: "",
    user_id: "",
    team_id: project.teamId ?? "",
    org_id: project.orgId ?? "",
    project_id: project.id,
    member_id: "",
    models: [],
    templates: [],
    max_budget: 0,
    spend: 0,
    rpm_limit: 0,
    tpm_limit: 0,
    max_request_cost: 0,
    budget_duration: "",
    expires: "",
    allowed_ips: [],
    allowed_endpoints: [],
    access_windows: [],
    access_time_zone: "",
    blocked: false,
    paused: false,
    paused_until: "",
    log_content: true,
    account_ids: [],
    mcp_server_ids: [],
    knowledge_store_ids: [],
    kind: "api",
    created_at: "",
  };
}

async function storePrincipal(store: PrincipalStore, actor: string): Promise<Principal> {
  const base: Principal = { ...sessionPrincipal({ id: "", orgId: store.orgId }), actor };
  if (!store.projectId) return base;
  const project = await db.orm.public.Project.where({ id: store.projectId }).select("id", "orgId", "teamId").first();
  if (!project) return base;
  return { ...base, teamId: project.teamId ?? "", key: projectKey(project) };
}

export async function ingestPrincipal(raw: unknown, store?: PrincipalStore): Promise<Principal | null> {
  const snap = asRecord(raw);
  const actor = typeof snap?.actor === "string" ? snap.actor : "";
  if (snap?.kind === "key" && typeof snap.keyId === "string") return keyPrincipal(snap.keyId);
  if (snap?.kind === "store" && typeof snap.storeId === "string") {
    const owner =
      store?.id === snap.storeId
        ? store
        : await db.orm.public.VectorStore.where({ id: snap.storeId }).select("id", "orgId", "projectId", "memberId", "userId").first();
    return owner ? storePrincipal(owner, actor) : null;
  }
  if (snap?.kind !== "user" || typeof snap.userId !== "string" || !snap.userId) return null;
  const user = await db.orm.public.User.where({ id: snap.userId }).select("id", "orgId", "blocked").first();
  if (!user || user.blocked) return store && companyStore(store) ? storePrincipal(store, actor || snap.userId) : null;
  const orgId = typeof snap.orgId === "string" && snap.orgId ? snap.orgId : (user.orgId ?? "");
  return { ...sessionPrincipal(user), orgId };
}

const CONSOLE_OWNER = "vector-store:";
const DOCUMENT_DEFAULTS = {
  folderId: null,
  sourceId: null,
  origin: "file",
  externalId: "",
  title: "",
  remoteVersion: "",
  createdBy: "",
  contentHash: "",
};
const GENERATION_SPAN = 2 ** 30;

function firstGeneration(): number {
  return randomInt(1, GENERATION_SPAN);
}
const ORPHAN_GRACE_MS = 60 * 60_000;

export function consoleFileOwner(storeId: string): string {
  return `${CONSOLE_OWNER}${storeId}`;
}

export async function purgeOrphanUploads(now = new Date()): Promise<number> {
  const rows = await db.orm.public.StoredObject.where({ kind: "file" })
    .where((object) => object.owner.like(prefixPattern(CONSOLE_OWNER)))
    .where((object) => object.createdAt.lt(new Date(now.getTime() - ORPHAN_GRACE_MS)))
    .where((object) => object.vectorFiles.none())
    .select("id")
    .limit(200)
    .all();
  let purged = 0;
  for (const row of rows) if (await deleteObject(row.id, "")) purged += 1;
  return purged;
}

async function readableFiles(owner: string, ids: string[]): Promise<Map<string, { filename: string; bytes: number }>> {
  const rows = await db.orm.public.StoredObject.where({ kind: "file" })
    .where((object) => object.id.in(ids))
    .where((object) => object.owner.in([owner, ""]))
    .select("id", "filename", "bytes")
    .all();
  return new Map(rows.map((row) => [row.id, { filename: row.filename, bytes: row.bytes }]));
}

export async function attachFiles(input: {
  store: VectorStoreRow;
  fileOwner: string;
  snapshot: IngestSnapshot;
  files: FileAttachRequest[];
  batchId: string;
}): Promise<VectorStoreFileRow[]> {
  const ids = [...new Set(input.files.map((file) => file.fileId))];
  if (!ids.length) return [];
  const names = await readableFiles(input.fileOwner, ids);
  const missing = ids.find((id) => !names.has(id));
  if (missing) throw new GateError(404, "not_found", `file ${missing} not found`, { param: "file_id" });
  const { count: existing } = await db.orm.public.VectorStoreFile.where({ storeId: input.store.id })
    .where((file) => file.fileId.notIn(ids))
    .aggregate((aggregate) => ({ count: aggregate.count() }));
  if (existing + ids.length > MAX_STORE_FILES) {
    throw new GateError(400, "invalid_request", `a vector store holds at most ${MAX_STORE_FILES} files`, {
      param: "file_ids",
    });
  }
  const seen = new Set<string>();
  const rows: VectorStoreFileRow[] = [];
  for (const file of input.files) {
    if (seen.has(file.fileId)) continue;
    seen.add(file.fileId);
    const stored = names.get(file.fileId);
    const data = {
      batchId: input.batchId,
      status: "in_progress",
      filename: stored?.filename ?? "",
      bytes: stored?.bytes ?? 0,
      attributes: file.attributes,
      chunkingType: file.chunk.type,
      chunkMaxTokens: file.chunk.maxTokens,
      chunkOverlapTokens: file.chunk.overlapTokens,
      usageBytes: 0,
      chunkCount: 0,
      lastError: null,
      ingestBy: input.snapshot,
      attempts: 0,
      leaseUntil: null,
      indexedAt: null,
      ...(file.document ?? {}),
    };
    const key = { storeId: input.store.id, fileId: file.fileId };
    const now = new Date();
    const create = { ...key, ...DOCUMENT_DEFAULTS, ...data, generation: firstGeneration(), createdAt: now, updatedAt: now };
    rows.push(
      await db.transaction(async (tx) => {
        await atomic.upsertIncrement(tx, "VectorStoreFile", {
          create,
          conflictOn: key,
          set: data,
          add: { generation: 1 },
        });
        return tx.orm.public.VectorStoreFile.where(key).firstOrThrow();
      }),
    );
  }
  evictFiles(input.store.id, ids);
  await touchStores([input.store]);
  return rows;
}

export async function storeFile(storeId: string, fileId: string): Promise<VectorStoreFileRow> {
  const row = await db.orm.public.VectorStoreFile.where({ storeId, fileId }).first();
  if (!row) throw new GateError(404, "not_found", `file ${fileId} is not in vector store ${storeId}`, { param: "file_id" });
  return row;
}

export async function updateFileAttributes(row: VectorStoreFileRow, attributes: Attributes): Promise<VectorStoreFileRow> {
  const updated = await db.orm.public.VectorStoreFile.where({ storeId: row.storeId, fileId: row.fileId }).update({ attributes });
  if (!updated) {
    throw new GateError(404, "not_found", `file ${row.fileId} is not in vector store ${row.storeId}`, { param: "file_id" });
  }
  return updated;
}

export async function detachFile(storeId: string, fileId: string): Promise<boolean> {
  const deleted = await db.orm.public.VectorStoreFile.where({ storeId, fileId }).deleteAndCount();
  evictFiles(storeId, [fileId]);
  await dropFileVectors(storeId, [fileId]).catch((err) =>
    logger.warn("rag.vector_drop_failed", { storeId, fileId, ...errorFields(err) }),
  );
  return deleted > 0;
}

export async function fileChunksJson(row: VectorStoreFileRow): Promise<JsonMap> {
  const chunks = await db.orm.public.VectorChunk.where({ storeId: row.storeId, fileId: row.fileId })
    .orderBy((chunk) => chunk.position.asc())
    .select("text")
    .all();
  return {
    object: "vector_store.file_content.page",
    data: chunks.map((chunk) => ({ type: "text", text: chunk.text })),
    has_more: false,
    next_page: null,
  };
}

export function newBatchId(): string {
  return `${BATCH_PREFIX}${newId(12)}`;
}

export async function batchJson(storeId: string, batchId: string): Promise<JsonMap> {
  const rows = await db.orm.public.VectorStoreFile.where({ storeId, batchId })
    .groupBy("status")
    .aggregate((aggregate) => ({ count: aggregate.count(), createdAt: aggregate.min("createdAt") }));
  if (!batchId || !rows.length) {
    throw new GateError(404, "not_found", `file batch ${batchId} not found`, { param: "batch_id" });
  }
  const counts = emptyCounts();
  let createdAt: Date | null = null;
  for (const row of rows) {
    const status = row.status as VectorFileStatus;
    if (FILE_STATUSES.includes(status)) counts[status] += row.count;
    counts.total += row.count;
    const first = row.createdAt;
    if (first && (!createdAt || first < createdAt)) createdAt = first;
  }
  const status =
    counts.in_progress > 0
      ? "in_progress"
      : counts.cancelled > 0
        ? "cancelled"
        : counts.failed === counts.total
          ? "failed"
          : "completed";
  return {
    id: batchId,
    object: "vector_store.file_batch",
    created_at: unixSeconds(createdAt),
    vector_store_id: storeId,
    status,
    file_counts: counts,
  };
}

export async function cancelBatch(storeId: string, batchId: string): Promise<void> {
  await db.orm.public.VectorStoreFile.where({ storeId, batchId, status: "in_progress" }).updateAndCount({
    status: "cancelled",
    leaseUntil: null,
  });
}

export async function expireVectorStores(now = new Date()): Promise<number> {
  const rows = await db.orm.public.VectorStore.where((store) => store.expiresAt.lt(now))
    .select("id")
    .limit(100)
    .all();
  let removed = 0;
  for (const row of rows) if (await deleteVectorStore(row.id)) removed += 1;
  return removed;
}
