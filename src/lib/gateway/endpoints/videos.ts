import "server-only";
import { createHash } from "node:crypto";
import db from "@/lib/db/prisma";
import { gatewayPath } from "@/lib/gateway/api-paths";
import { asRecord, ownerId } from "@/lib/gateway/core";
import { readModelRequest } from "@/lib/gateway/endpoints/multipart";
import { GateError } from "@/lib/gateway/errors";
import { mediaSpecFor } from "@/lib/gateway/media/media-models";
import { measureVideo } from "@/lib/gateway/media/video-usage";
import { canReadObject, getObject, putObject, updateObjectPayload } from "@/lib/gateway/storage/objects";
import { jsonFingerprint, requestFingerprint } from "@/lib/gateway/storage/idempotency";
import { parseJsonOrNull } from "@/lib/utils/json";
import type { JsonMap, Principal, ProxyFirstResult } from "@/types/gateway";
import type { MediaMeasure, MediaOperation } from "@/types/media";

export const VIDEO_KIND = "video";
export const MAX_VIDEO_PAGE = 100;
export const DEFAULT_VIDEO_PAGE = 20;
const FAILED = "failed";
const GATEWAY_ONLY_FIELDS = new Set(["fallbacks", "fallback", "tags", "tag"]);
const INTERNAL_FIELDS = ["media_file"];
const PAGE_SIZE = /^\d{1,3}$/;

export type VideoUpload = { name: string; file: File };

export type VideoRequest = { body: JsonMap; form: FormData | null; uploads: VideoUpload[]; fingerprint: () => string };

export async function videoRecord(principal: Principal, id: string) {
  const object = await getObject(id);
  const upstreamId = typeof object?.meta.upstream_id === "string" ? object.meta.upstream_id : "";
  if (!object || object.kind !== VIDEO_KIND || !upstreamId || !canReadObject(object, principal)) {
    throw new GateError(404, "not_found", "video not found", { param: "id" });
  }
  const model = typeof object.meta.model === "string" ? object.meta.model : "";
  return { object, model, upstreamId };
}

export async function storeVideo(principal: Principal, model: string, upstream: unknown): Promise<JsonMap> {
  const json = asRecord(upstream) ?? {};
  const upstreamId = typeof json.id === "string" ? json.id : "";
  if (!upstreamId) throw new GateError(502, "upstream_error", "upstream returned no video id");
  const stored = await putObject({
    kind: VIDEO_KIND,
    owner: ownerId(principal),
    contentType: "application/json",
    payload: Buffer.from(JSON.stringify(json)),
    meta: { model, upstream_id: upstreamId },
  });
  return { ...json, id: stored.id };
}

export async function refreshVideo(id: string, upstream: unknown): Promise<JsonMap> {
  const json = asRecord(upstream) ?? {};
  await updateObjectPayload(id, Buffer.from(JSON.stringify(json)));
  return { ...json, id };
}

export function storedVideoJson(payload: Uint8Array): JsonMap {
  return asRecord(parseJsonOrNull(Buffer.from(payload).toString("utf8"))) ?? {};
}

export function videoFailed(upstream: unknown): boolean {
  return asRecord(upstream)?.status === FAILED;
}

export function videoMeasure(
  operation: MediaOperation,
  body: JsonMap,
  hit: Pick<ProxyFirstResult, "dep" | "alias" | "json">,
): MediaMeasure {
  if (videoFailed(hit.json)) return { operation, quantities: [] };
  return measureVideo(operation, body, hit.json, mediaSpecFor([hit.dep.model, hit.alias]));
}

function sha256(bytes: ArrayBuffer): string {
  return createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
}

export async function readVideoRequest(req: Request, principal: Principal): Promise<VideoRequest> {
  const { body, rawBody } = await readModelRequest(req, principal);
  if (!rawBody) return { body, form: null, uploads: [], fingerprint: () => jsonFingerprint(req, body) };
  const uploads = [...rawBody.entries()].flatMap(([name, value]) => (typeof value === "string" ? [] : [{ name, file: value }]));
  const files = await Promise.all(
    uploads.map(async ({ name, file }) => ({
      name,
      filename: file.name,
      contentType: file.type,
      sha256: sha256(await file.arrayBuffer()),
    })),
  );
  const endpoint = gatewayPath(new URL(req.url).pathname);
  return {
    body,
    form: rawBody,
    uploads,
    fingerprint: () => requestFingerprint({ method: req.method, endpoint, fields: body, files }),
  };
}

export function videoForm(clean: JsonMap, uploads: readonly VideoUpload[]): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(clean)) {
    if (GATEWAY_ONLY_FIELDS.has(key) || value === undefined || value === null) continue;
    form.set(key, typeof value === "string" ? value : JSON.stringify(value));
  }
  for (const { name, file } of uploads) form.append(name, file, file.name);
  return form;
}

function pageSizeOf(raw: string | null): number {
  if (raw === null) return DEFAULT_VIDEO_PAGE;
  const size = PAGE_SIZE.test(raw) ? Number(raw) : 0;
  if (size < 1 || size > MAX_VIDEO_PAGE) {
    throw new GateError(400, "invalid_request", `limit must be an integer from 1 to ${MAX_VIDEO_PAGE}`, { param: "limit" });
  }
  return size;
}

function orderOf(raw: string | null): "asc" | "desc" {
  if (raw === null || raw === "desc") return "desc";
  if (raw === "asc") return "asc";
  throw new GateError(400, "invalid_request", "order must be asc or desc", { param: "order" });
}

async function listedVideo(row: { id: string; payload: Uint8Array | null; createdAt: Date }): Promise<JsonMap> {
  const payload = row.payload?.byteLength ? row.payload : ((await getObject(row.id))?.payload ?? new Uint8Array());
  const json = storedVideoJson(payload);
  for (const field of INTERNAL_FIELDS) delete json[field];
  return { object: "video", created_at: Math.floor(row.createdAt.getTime() / 1000), ...json, id: row.id };
}

export async function listVideos(principal: Principal, search: URLSearchParams): Promise<JsonMap> {
  const limit = pageSizeOf(search.get("limit"));
  const order = orderOf(search.get("order"));
  const after = search.get("after")?.trim() ?? "";
  const owner = ownerId(principal);
  const empty = { object: "list", data: [], first_id: null, last_id: null, has_more: false };
  if (!owner) return empty;
  const anchor = after
    ? await db.orm.public.StoredObject.select("id", "createdAt").where({ id: after, kind: VIDEO_KIND, owner }).first()
    : null;
  if (after && !anchor) throw new GateError(400, "invalid_request", "after names no video of this caller", { param: "after" });
  const rows = await db.orm.public.StoredObject.select("id", "payload", "createdAt")
    .where({ kind: VIDEO_KIND, owner })
    .where((row, { fns }) => {
      if (!anchor) return fns.and();
      const beyond = order === "desc" ? row.createdAt.lt(anchor.createdAt) : row.createdAt.gt(anchor.createdAt);
      const tied = order === "desc" ? row.id.lt(anchor.id) : row.id.gt(anchor.id);
      return fns.or(beyond, fns.and(row.createdAt.eq(anchor.createdAt), tied));
    })
    .orderBy(order === "desc" ? [(row) => row.createdAt.desc(), (row) => row.id.desc()] : [(row) => row.createdAt.asc(), (row) => row.id.asc()])
    .limit(limit + 1)
    .all();
  const page = rows.slice(0, limit);
  const data = await Promise.all(page.map(listedVideo));
  return {
    object: "list",
    data,
    first_id: page[0]?.id ?? null,
    last_id: page.at(-1)?.id ?? null,
    has_more: rows.length > limit,
  };
}
