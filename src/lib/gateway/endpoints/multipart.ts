import "server-only";
import { noteRequestedFallbacks, noteRequestedModel, readBody } from "@/lib/gateway/access/gate";
import { canonicalBody } from "@/lib/gateway/routing/name-route";
import { assertContentLength, MAX_UPLOAD_BYTES } from "@/lib/http/api";
import type { JsonMap, Principal } from "@/types/gateway";

export async function readModelRequest(
  req: Request,
  principal?: Principal,
): Promise<{ body: JsonMap; rawBody?: FormData; contentType: string }> {
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.includes("multipart/form-data")) {
    const raw = await readBody(req);
    noteRequestedModel(principal, raw);
    const body = await canonicalBody(raw);
    noteRequestedFallbacks(principal, raw, body);
    return { body, contentType };
  }
  assertContentLength(req, MAX_UPLOAD_BYTES);
  const form = await req.formData();
  const raw: JsonMap = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") raw[key] = value;
  }
  noteRequestedModel(principal, raw);
  const body = await canonicalBody(raw);
  noteRequestedFallbacks(principal, raw, body);
  return { body, rawBody: form, contentType };
}
