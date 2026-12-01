import "server-only";
import { allowServing } from "@/lib/gateway/access/gate";
import { GateError } from "@/lib/gateway/errors";
import { isPayloadTooLarge, readText } from "@/lib/http/api";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { beginAuthorization } from "@/lib/oauth/authorize";
import { registerClient } from "@/lib/oauth/clients";
import { resourceForPath } from "@/lib/oauth/config";
import { OAuthError, isOAuthError, oauthErrorResponse, oauthJson, OAUTH_CORS_HEADERS } from "@/lib/oauth/errors";
import { authorizationServerMetadata, protectedResourceMetadata } from "@/lib/oauth/metadata";
import { oauthSettings } from "@/lib/oauth/settings";
import { exchangeToken, revokeToken } from "@/lib/oauth/tokens";
import { parseJsonOrNull } from "@/lib/utils/json";

const MAX_FORM_BYTES = 16 * 1024;
const MAX_REGISTRATION_BYTES = 64 * 1024;
const METADATA_CACHE = "public, max-age=300";

async function guarded(work: () => Promise<Response>): Promise<Response> {
  try {
    allowServing();
    return await work();
  } catch (err) {
    if (isOAuthError(err)) return oauthErrorResponse(err);
    if (isPayloadTooLarge(err)) return oauthErrorResponse(new OAuthError("invalid_request", "request body is too large", 413));
    if (err instanceof GateError) {
      return oauthErrorResponse(new OAuthError("temporarily_unavailable", "the hub is restarting", 503));
    }
    logger.error("oauth.endpoint_failed", errorFields(err));
    return oauthErrorResponse(new OAuthError("temporarily_unavailable", "internal error", 500));
  }
}

async function readFormBody(req: Request): Promise<URLSearchParams> {
  const type = (req.headers.get("content-type") ?? "").toLowerCase();
  if (!type.startsWith("application/x-www-form-urlencoded")) {
    throw new OAuthError("invalid_request", "the body must be application/x-www-form-urlencoded");
  }
  return new URLSearchParams(await readText(req, MAX_FORM_BYTES));
}

export function authorizationServerResponse(): Promise<Response> {
  return guarded(async () => {
    const settings = await oauthSettings();
    if (!settings.enabled) return oauthJson({ error: "not_found" }, 404);
    return Response.json(authorizationServerMetadata(settings), {
      headers: { ...OAUTH_CORS_HEADERS, "Cache-Control": METADATA_CACHE },
    });
  });
}

export function protectedResourceResponse(path: string): Promise<Response> {
  return guarded(async () => {
    const resource = resourceForPath(path || "/api/v1/mcp");
    const settings = await oauthSettings();
    if (!resource || !settings.enabled) return oauthJson({ error: "not_found" }, 404);
    return Response.json(protectedResourceMetadata(resource), {
      headers: { ...OAUTH_CORS_HEADERS, "Cache-Control": METADATA_CACHE },
    });
  });
}

function plainPage(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export async function authorizeResponse(req: Request): Promise<Response> {
  try {
    allowServing();
    const outcome = await beginAuthorization(new URL(req.url).searchParams, req.headers);
    if (outcome.kind === "redirect") {
      return new Response(null, {
        status: 302,
        headers: { Location: outcome.url, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
      });
    }
    const status = outcome.error === "temporarily_unavailable" ? 429 : 400;
    return plainPage(status, `This sign-in request cannot continue (${outcome.error}): ${outcome.detail}.`);
  } catch (err) {
    logger.error("oauth.authorize_failed", errorFields(err));
    return plainPage(500, "This sign-in request cannot continue right now.");
  }
}

export function tokenResponse(req: Request): Promise<Response> {
  return guarded(async () => oauthJson(await exchangeToken(await readFormBody(req), req.headers)));
}

export function revocationResponse(req: Request): Promise<Response> {
  return guarded(async () => {
    await revokeToken(await readFormBody(req), req.headers);
    return oauthJson({});
  });
}

export function registrationResponse(req: Request): Promise<Response> {
  return guarded(async () => {
    const type = (req.headers.get("content-type") ?? "").toLowerCase();
    if (!type.startsWith("application/json")) throw new OAuthError("invalid_client_metadata", "the body must be JSON");
    const body = parseJsonOrNull(await readText(req, MAX_REGISTRATION_BYTES));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new OAuthError("invalid_client_metadata", "the body must be a JSON object");
    return oauthJson(await registerClient(body, req.headers), 201);
  });
}
