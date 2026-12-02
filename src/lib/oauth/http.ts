import "server-only";
import { NextResponse } from "next/server";
import { isPayloadTooLarge, readText } from "@/lib/http/api";
import { clientBucket, clientIp } from "@/lib/http/client-ip";
import { MAX_REQUEST_BYTES } from "@/lib/oauth/constants";
import type { OAuthErrorCode } from "@/types/oauth";

export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
  "access-control-max-age": "86400",
};

const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };

export class OAuthError extends Error {
  constructor(
    readonly code: OAuthErrorCode,
    readonly description: string,
    readonly status = 400,
  ) {
    super(description);
    this.name = "OAuthError";
  }
}

export function oauthJson(body: unknown, status = 200, headers: Record<string, string> = {}): NextResponse {
  return NextResponse.json(body, { status, headers: { ...CORS_HEADERS, ...NO_STORE, ...headers } });
}

export function publicJson(body: unknown): NextResponse {
  return NextResponse.json(body, { headers: { ...CORS_HEADERS, "cache-control": "public, max-age=300" } });
}

export function oauthErrorResponse(err: unknown): NextResponse {
  if (err instanceof OAuthError) {
    const headers: Record<string, string> =
      err.status === 401 ? { "www-authenticate": 'Basic realm="oauth", charset="UTF-8"' } : {};
    return oauthJson({ error: err.code, error_description: err.description }, err.status, headers);
  }
  if (isPayloadTooLarge(err)) return oauthJson({ error: "invalid_request", error_description: "request body is too large" }, 413);
  if (err instanceof Error && err.message === "RATE_LIMITED") {
    return oauthJson({ error: "temporarily_unavailable", error_description: "too many requests" }, 429, { "retry-after": "60" });
  }
  return oauthJson({ error: "server_error", error_description: "internal server error" }, 500);
}

export function preflight(): NextResponse {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export function requestClientKey(req: Request): string {
  return clientBucket(clientIp(req.headers));
}

export async function readParams(req: Request): Promise<URLSearchParams> {
  const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
  const text = await readText(req, MAX_REQUEST_BYTES);
  if (contentType.startsWith("application/x-www-form-urlencoded")) return new URLSearchParams(text);
  if (contentType.startsWith("application/json")) {
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      throw new OAuthError("invalid_request", "request body must be valid JSON");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new OAuthError("invalid_request", "request body must be an object");
    }
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(parsed)) {
      if (typeof value === "string") params.set(name, value);
    }
    return params;
  }
  throw new OAuthError("invalid_request", "use application/x-www-form-urlencoded");
}

export function singleParam(params: URLSearchParams, name: string): string {
  const values = params.getAll(name);
  if (values.length > 1) throw new OAuthError("invalid_request", `${name} must not repeat`);
  return values[0] ?? "";
}

function decodeBasicPart(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    throw new OAuthError("invalid_client", "malformed client credentials", 401);
  }
}

export type ClientCredentials = { clientId: string; secret: string; method: "none" | "client_secret_post" | "client_secret_basic" };

export function clientCredentials(req: Request, params: URLSearchParams): ClientCredentials {
  const header = req.headers.get("authorization") ?? "";
  const basic = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
  const formId = singleParam(params, "client_id");
  const formSecret = singleParam(params, "client_secret");
  if (basic) {
    if (formSecret) throw new OAuthError("invalid_request", "use one client authentication method");
    const decoded = Buffer.from(basic[1]!, "base64").toString("utf8");
    const split = decoded.indexOf(":");
    if (split < 0) throw new OAuthError("invalid_client", "malformed client credentials", 401);
    const clientId = decodeBasicPart(decoded.slice(0, split));
    if (formId && formId !== clientId) throw new OAuthError("invalid_client", "client_id does not match", 401);
    return { clientId, secret: decodeBasicPart(decoded.slice(split + 1)), method: "client_secret_basic" };
  }
  if (!formId) throw new OAuthError("invalid_client", "client_id is required", 401);
  return formSecret
    ? { clientId: formId, secret: formSecret, method: "client_secret_post" }
    : { clientId: formId, secret: "", method: "none" };
}
