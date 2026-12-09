import "server-only";
import { ApiProblem } from "@/lib/http/problem";
import { asRecord, asString } from "@/lib/gateway/core";
import { ANTHROPIC_VERSION, resolveTryTarget } from "@/lib/gateway/endpoints/openapi";
import { gatewayPath } from "@/lib/gateway/api-paths";
import { mintTryBearer } from "@/lib/gateway/access/try-bearer";
import { env } from "@/lib/env";
import type { TrySnapshot } from "@/types/api-ref";
import type { JsonMap } from "@/types/gateway";

const MAX_BODY_CHARS = 256_000;
const MAX_RESPONSE_BYTES = 1_000_000;

function paramMap(value: unknown): Record<string, string> {
  const rec = asRecord(value);
  if (!rec) return {};
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(rec)) {
    if (typeof item === "string") out[key] = item;
  }
  return out;
}

export async function tryGatewayRequest(userId: string, payload: JsonMap): Promise<TrySnapshot> {
  const method = asString(payload.method).toUpperCase();
  const templatePath = asString(payload.path);
  const body = asString(payload.body);
  if (body.length > MAX_BODY_CHARS) throw new ApiProblem("PAYLOAD_TOO_LARGE");

  const target = resolveTryTarget(method, templatePath, paramMap(payload.params));
  if (!target.ok) throw new ApiProblem(target.error);

  const origin = new URL(env.NEXT_PUBLIC_APP_URL).origin;
  const url = new URL(target.path, origin);
  if (url.origin !== origin || !gatewayPath(url.pathname).startsWith("/v1/")) {
    throw new ApiProblem("INVALID_PATH");
  }

  const bearer = mintTryBearer(userId);
  const headers = new Headers({ Authorization: `Bearer ${bearer}`, Accept: "*/*" });
  if (payload.format === "anthropic") headers.set("anthropic-version", ANTHROPIC_VERSION);
  const hasBody = target.method !== "GET" && target.method !== "DELETE" && body.length > 0;
  if (hasBody) headers.set("Content-Type", "application/json");

  const started = Date.now();
  let upstream: Response;
  try {
    upstream = await fetch(url, {
      method: target.method,
      headers,
      body: hasBody ? body : undefined,
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    throw new ApiProblem("UPSTREAM_FAILED", "the gateway did not respond");
  }

  const buf = Buffer.from(await upstream.arrayBuffer());
  const bytes = buf.byteLength;
  const contentType = upstream.headers.get("content-type") ?? "";
  const isText =
    !contentType ||
    contentType.includes("json") ||
    contentType.startsWith("text/") ||
    contentType.includes("xml") ||
    contentType.includes("javascript") ||
    contentType.includes("event-stream");
  return {
    status: upstream.status,
    latencyMs: Date.now() - started,
    contentType,
    bytes,
    binary: !isText && bytes > 0,
    body: isText ? buf.subarray(0, MAX_RESPONSE_BYTES).toString("utf8") : "",
  };
}
