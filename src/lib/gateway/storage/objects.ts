import "server-only";
import db from "@/lib/db/prisma";
import { not } from "@prisma/orm-postgres/orm-client";
import { prefixPattern } from "@/lib/db/like";
import type { JsonObject } from "@/lib/db/types";
import { BATCH_QUEUED, BATCH_RESULT_PURPOSE, BATCH_RUNNING } from "@/lib/gateway/protocols/batch-format";
import { ownerId } from "@/lib/gateway/core";
import { objectStorageKey, resolveS3Config } from "@/lib/s3/config";
import { s3Delete, s3Get, s3PublicUrl, s3Put } from "@/lib/s3/client";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import type { StoredObjectRecord, StoredPayloadLocation, Principal } from "@/types/gateway";
import type { S3Runtime } from "@/types/s3";

function asMeta(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function storageOf(meta: Record<string, unknown>): StoredPayloadLocation | null {
  const rec = asMeta(meta.storage);
  if (rec.backend !== "s3" || typeof rec.key !== "string" || !rec.key) return null;
  return {
    backend: "s3",
    key: rec.key,
    url: typeof rec.url === "string" ? rec.url : undefined,
  };
}

function toStored(row: {
  id: string;
  kind: string;
  owner: string;
  filename: string;
  purpose: string;
  contentType: string;
  bytes: number;
  payload: Uint8Array | null;
  meta: unknown;
  createdAt: Date;
}): StoredObjectRecord {
  return {
    id: row.id,
    kind: row.kind,
    owner: row.owner,
    filename: row.filename,
    purpose: row.purpose,
    contentType: row.contentType,
    bytes: row.bytes,
    payload: row.payload ?? new Uint8Array(),
    meta: asMeta(row.meta),
    createdAt: row.createdAt,
  };
}

async function loadPayload(stored: StoredObjectRecord, runtime: S3Runtime | null): Promise<StoredObjectRecord> {
  const storage = storageOf(stored.meta);
  if (!storage || stored.payload.byteLength) return stored;
  if (!runtime) return stored;
  const got = await s3Get(runtime, storage.key);
  return {
    ...stored,
    payload: got.body,
    contentType: stored.contentType || got.contentType,
  };
}

export async function putObject(input: {
  kind: string;
  owner: string;
  filename?: string;
  purpose?: string;
  contentType?: string;
  payload: Uint8Array | Buffer;
  meta?: Record<string, unknown>;
}): Promise<StoredObjectRecord> {
  const payload = Buffer.from(input.payload);
  const runtime = await resolveS3Config();
  const meta = { ...(input.meta ?? {}) };
  let dbPayload: Buffer | null = payload;
  if (runtime) {
    const rowId = crypto.randomUUID();
    const key = objectStorageKey(
      input.kind,
      rowId,
      input.filename || "blob",
    );
    await s3Put(runtime, key, payload, input.contentType || "application/octet-stream");
    meta.storage = {
      backend: "s3",
      key,
      url: s3PublicUrl(runtime, key),
    } satisfies StoredPayloadLocation;
    dbPayload = null;
    const row = await db.orm.public.StoredObject.create({
      id: rowId,
      kind: input.kind,
      owner: input.owner,
      filename: input.filename ?? "",
      purpose: input.purpose ?? "",
      contentType: input.contentType ?? "",
      bytes: payload.byteLength,
      payload: dbPayload,
      meta: meta as JsonObject,
    });
    return { ...toStored(row), payload };
  }
  const row = await db.orm.public.StoredObject.create({
    kind: input.kind,
    owner: input.owner,
    filename: input.filename ?? "",
    purpose: input.purpose ?? "",
    contentType: input.contentType ?? "",
    bytes: payload.byteLength,
    payload: dbPayload ? new Uint8Array(dbPayload) : null,
    meta: meta as JsonObject,
  });
  return toStored(row);
}

export async function getObject(id: string): Promise<StoredObjectRecord | null> {
  const row = await db.orm.public.StoredObject.where({ id }).first();
  if (!row) return null;
  const stored = toStored(row);
  return loadPayload(stored, await resolveS3Config());
}

export async function listObjects(kind: string, owner: string): Promise<StoredObjectRecord[]> {
  const rows = await db.orm.public.StoredObject.where({ kind, owner: owner || undefined })
    .orderBy((row) => row.createdAt.desc())
    .limit(200)
    .all();
  return rows.map(toStored);
}

async function storeUpdate(id: string, data: { payload: Uint8Array | null; bytes: number; meta: JsonObject }): Promise<void> {
  if (!(await db.orm.public.StoredObject.where({ id }).update(data))) throw new Error("NOT_FOUND");
}

export async function updateObjectPayload(
  id: string,
  payload: Uint8Array | Buffer,
  meta?: Record<string, unknown>,
): Promise<void> {
  const buf = Buffer.from(payload);
  const existing = await db.orm.public.StoredObject.where({ id }).first();
  if (!existing) return;
  const currentMeta = { ...asMeta(existing.meta), ...(meta ?? {}) };
  const runtime = await resolveS3Config();
  const storage = storageOf(currentMeta);
  if (runtime) {
    const key =
      storage?.key ||
      objectStorageKey(existing.kind, id, existing.filename || "blob");
    await s3Put(runtime, key, buf, existing.contentType || "application/octet-stream");
    currentMeta.storage = {
      backend: "s3",
      key,
      url: s3PublicUrl(runtime, key),
    } satisfies StoredPayloadLocation;
    await storeUpdate(id, { payload: null, bytes: buf.byteLength, meta: currentMeta as JsonObject });
    return;
  }
  await storeUpdate(id, { payload: new Uint8Array(buf), bytes: buf.byteLength, meta: currentMeta as JsonObject });
}

export async function deleteObject(id: string, owner: string): Promise<boolean> {
  const row = await db.orm.public.StoredObject.where({ id }).first();
  if (!row) return false;
  if (owner && row.owner !== owner) return false;
  const storage = storageOf(asMeta(row.meta));
  if (storage) {
    const runtime = await resolveS3Config();
    if (runtime) {
      await s3Delete(runtime, storage.key).catch((err) => {
        logger.error("storage.s3_delete_failed", { objectId: id, ...errorFields(err) });
      });
    }
  }
  if (!(await db.orm.public.StoredObject.where({ id }).delete())) throw new Error("NOT_FOUND");
  return true;
}

export function canReadObject(object: StoredObjectRecord, principal: Principal): boolean {
  const owner = ownerId(principal);
  return object.owner === owner || object.owner === "";
}

export function fileJson(object: StoredObjectRecord) {
  const storage = storageOf(object.meta);
  return {
    id: object.id,
    object: "file",
    bytes: object.bytes,
    created_at: Math.floor(object.createdAt.getTime() / 1000),
    filename: object.filename,
    purpose: object.purpose,
    url: storage?.url,
  };
}

export function payloadJson(object: StoredObjectRecord): unknown {
  try {
    return JSON.parse(Buffer.from(object.payload).toString("utf8"));
  } catch {
    return {};
  }
}

const PURGE_LIMIT = 500;

export async function purgeStoredObjects(input: {
  generatedBefore: Date | null;
  uploadsBefore: Date | null;
}): Promise<number> {
  const { generatedBefore, uploadsBefore } = input;
  if (!generatedBefore && !uploadsBefore) return 0;
  const rows = await db.orm.public.StoredObject.select("id")
    .where((row, { fns }) =>
      fns.or(
        ...(generatedBefore
          ? [
              fns.and(row.kind.in(["response", "video"]), row.createdAt.lt(generatedBefore)),
              fns.and(
                row.kind.eq("batch"),
                row.createdAt.lt(generatedBefore),
                row.purpose.neq(BATCH_QUEUED),
                not(row.purpose.like(prefixPattern(BATCH_RUNNING))),
              ),
              fns.and(row.kind.eq("file"), row.purpose.eq(BATCH_RESULT_PURPOSE), row.createdAt.lt(generatedBefore)),
            ]
          : []),
        ...(uploadsBefore
          ? [fns.and(row.kind.eq("file"), row.purpose.neq(BATCH_RESULT_PURPOSE), row.createdAt.lt(uploadsBefore))]
          : []),
      ),
    )
    .orderBy((row) => row.createdAt.asc())
    .limit(PURGE_LIMIT)
    .all();
  let purged = 0;
  for (const row of rows) {
    if (await deleteObject(row.id, "")) purged += 1;
  }
  return purged;
}
