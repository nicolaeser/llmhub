import "server-only";
import { isUtf8 } from "node:buffer";
import { asRecord, asString } from "@/lib/gateway/core";
import { GateError } from "@/lib/gateway/errors";
import { systemOneBytes } from "@/lib/gateway/protocols/systemone-encoding";
import { sniffAttachmentType } from "@/lib/gateway/request-logs/log-attachments";
import { mapScannedStrings } from "@/lib/gateway/safety/pii";
import { bytesBody, MAX_JSON_BYTES } from "@/lib/http/api";
import { parseJsonOrNull } from "@/lib/utils/json";
import { systemOneResponseSchema, type SystemOneRequest } from "@/schemas/decisions";
import type { OutputScreen } from "@/lib/gateway/safety/guardrails";
import type { JsonMap } from "@/types/gateway";

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "application/octet-stream", ""]);
const MAX_DEPTH = 64;

function checkValue(value: unknown, levels: number): void {
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new GateError(400, "invalid_request", "numbers must be finite");
  }
  if (!value || typeof value !== "object") return;
  if (levels === 0) throw new GateError(400, "invalid_request", "request exceeds the maximum nesting depth");
  for (const child of Object.values(value)) checkValue(child, levels - 1);
}

function parseBody(bytes: Buffer): JsonMap {
  if (!isUtf8(bytes)) throw new GateError(400, "invalid_json", "expected UTF-8 JSON");
  const text = bytes.toString("utf8");
  const json = parseJsonOrNull(text);
  if (json === null && text.trim() !== "null") throw new GateError(400, "invalid_json", "request body must be JSON");
  const body = asRecord(json);
  if (!body || !asString(body.model).trim()) {
    throw new GateError(422, "invalid_request", "model is required", { param: "model" });
  }
  for (const [field, value] of Object.entries(body)) checkValue(value, field === "questions" ? MAX_DEPTH + 2 : MAX_DEPTH);
  return body;
}

function invalidParts(): GateError {
  return new GateError(400, "invalid_request", "expected a request part followed by one file per image part");
}

async function multipartBody(bytes: Buffer, contentType: string, files: Map<string, File>): Promise<JsonMap> {
  const response = new Response(bytesBody(bytes), { headers: { "content-type": contentType } });
  const form = await response.formData().catch(() => {
    throw invalidParts();
  });
  const entries = form.entries();
  const first = entries.next().value;
  if (!first || first[0] !== "request") throw invalidParts();
  const request = first[1];
  const body = parseBody(typeof request === "string" ? Buffer.from(request) : Buffer.from(await request.arrayBuffer()));
  for (const [name, part] of entries) {
    if (!name || name === "request" || files.has(name) || typeof part === "string" || !IMAGE_TYPES.has(part.type)) {
      throw invalidParts();
    }
    files.set(name, part);
  }
  return body;
}

export async function readSystemOneBody(req: Request, files: Map<string, File>): Promise<JsonMap> {
  const bytes = await systemOneBytes(req);
  const type = req.headers.get("content-type") ?? "";
  return /^multipart\/form-data\b/i.test(type) ? multipartBody(bytes, type, files) : parseBody(bytes);
}

export function systemOneEncoder(assets: SystemOneRequest["assets"], files: Map<string, File>) {
  const remaining = new Set(files.keys());
  for (const { part } of Object.values(assets ?? {})) {
    if (part && !remaining.delete(part)) throw invalidParts();
  }
  if (remaining.size) throw invalidParts();
  if (!files.size) return undefined;
  return async (payload: JsonMap, kind: string) => {
    if (kind === "openrouter" || kind === "openrouter_eu") return inlineImages(payload, files);
    const form = new FormData();
    form.append("request", new Blob([JSON.stringify(payload)], { type: "application/json" }), "request.json");
    for (const [name, file] of files) form.append(name, file, "image");
    return form;
  };
}

async function inlineImages(payload: JsonMap, files: Map<string, File>): Promise<string> {
  const assets = { ...asRecord(payload.assets) };
  for (const [id, value] of Object.entries(assets)) {
    const asset = asRecord(value);
    const file = files.get(asString(asset?.part));
    if (!file) continue;
    const bytes = Buffer.from(await file.arrayBuffer());
    const type = sniffAttachmentType(bytes);
    if (type !== "image/png" && type !== "image/jpeg") throw new GateError(400, "invalid_request", "expected a PNG or JPEG image");
    const format = type === "image/png" ? "png" : "jpg";
    assets[id] = { type: "image", format, data_base64: bytes.toString("base64") };
  }
  const text = JSON.stringify({ ...payload, assets });
  if (Buffer.byteLength(text) > MAX_JSON_BYTES) throw new GateError(413, "payload_too_large", "encoded images exceed the request size limit");
  return text;
}

export function systemOneReply(json: unknown, questions: SystemOneRequest["questions"], screen: OutputScreen | null) {
  const parsed = systemOneResponseSchema.safeParse(json);
  if (!parsed.success || Object.keys(parsed.data.answers).length !== Object.keys(questions).length) {
    throw new GateError(502, "upstream_error", "invalid System One response");
  }
  const reply = parsed.data;
  for (const [key, question] of Object.entries(questions)) {
    const answer = reply.answers[key];
    if (!answer || (answer.type !== question.type && answer.type !== "refusal")) {
      throw new GateError(502, "upstream_error", "missing or mismatched System One answer");
    }
    if (answer.type === "choice" && question.type === "choice" && !Object.hasOwn(question.criteria, answer.choice)) {
      throw new GateError(502, "upstream_error", "System One choice is not among the offered options");
    }
    if (answer.type === "score" && question.type === "score" && (answer.score < 0 || answer.score > question.criteria.length - 1)) {
      throw new GateError(502, "upstream_error", "System One score is outside the requested scale");
    }
    if (screen && answer.type === "score" && answer.legend !== undefined) {
      answer.legend = mapScannedStrings(answer.legend, (text) => screen.text(text));
    }
  }
  if (screen && reply.annotations !== undefined) {
    reply.annotations = mapScannedStrings(reply.annotations, (text) => screen.text(text));
  }
  if (screen?.blocked) throw new GateError(400, "guardrail_blocked", "response blocked by guardrail policy");
  return reply;
}
