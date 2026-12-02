import "server-only";
import prisma from "@/lib/db/prisma";
import { logger } from "@/lib/logging/logger";
import { allowRequest } from "@/lib/rate-limit/window";
import { resolveClient, touchClient } from "@/lib/oauth/clients";
import {
  AUTHORIZATION_REQUEST_TTL_MS,
  AUTHORIZE_LIMIT,
  MAX_STATE_LENGTH,
  OAUTH_CONSENT_PATH,
} from "@/lib/oauth/constants";
import { OAuthError } from "@/lib/oauth/http";
import { oauthIssuer } from "@/lib/oauth/issuer";
import { chooseRedirectUri, redirectKind, withQuery } from "@/lib/oauth/redirect-uri";
import { parseResource } from "@/lib/oauth/resource";
import { newRequestId, validChallenge } from "@/lib/oauth/tokens";
import type { OAuthAuthorizeOutcome, OAuthErrorCode, OAuthPageError } from "@/types/oauth";

const SINGLE_PARAMS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "state",
  "scope",
  "resource",
] as const;

function pageError(reason: OAuthPageError): OAuthAuthorizeOutcome {
  return { kind: "error", reason };
}

export function errorRedirect(redirectUri: string, issuer: string, code: OAuthErrorCode, description: string, state: string): string {
  return withQuery(redirectUri, { error: code, error_description: description, state, iss: issuer });
}

export function consentLocation(issuer: string, query: Record<string, string>): string {
  return withQuery(`${issuer}${OAUTH_CONSENT_PATH}`, query);
}

export async function startAuthorization(query: URLSearchParams, clientKey: string): Promise<OAuthAuthorizeOutcome> {
  if (!(await allowRequest(`oauth-authorize:${clientKey}`, AUTHORIZE_LIMIT.perClient, AUTHORIZE_LIMIT.windowMs))) {
    return pageError("rate_limited");
  }
  const repeated = SINGLE_PARAMS.filter((name) => query.getAll(name).length > 1);
  const clientId = query.get("client_id") ?? "";
  if (!clientId || repeated.includes("client_id") || repeated.includes("redirect_uri")) return pageError("request_invalid");

  let client;
  try {
    client = await resolveClient(clientId, clientKey);
  } catch (err) {
    if (err instanceof OAuthError) return pageError(err.code === "temporarily_unavailable" ? "rate_limited" : "client_metadata");
    throw err;
  }
  if (!client) return pageError("client_unknown");

  const requestedRedirect = query.get("redirect_uri") ?? "";
  const redirectUri = chooseRedirectUri(client.redirectUris, requestedRedirect);
  if (!redirectUri) return pageError("redirect_uri");

  const issuer = oauthIssuer();
  const state = query.get("state") ?? "";
  const fail = (code: OAuthErrorCode, description: string, page: OAuthPageError = "request_invalid"): OAuthAuthorizeOutcome => {
    if (redirectKind(redirectUri) !== "loopback") {
      logger.info("oauth.authorize_refused", { clientId: client.id, error: code, description });
      return pageError(page);
    }
    return {
      kind: "redirect",
      location: errorRedirect(redirectUri, issuer, code, description, state.length <= MAX_STATE_LENGTH ? state : ""),
    };
  };

  if (repeated.length) return fail("invalid_request", `${repeated[0]} must not repeat`);
  if (state.length > MAX_STATE_LENGTH) return fail("invalid_request", "state is too long");
  if (query.get("response_type") !== "code") return fail("unsupported_response_type", "only response_type=code is supported");
  if (query.get("code_challenge_method") !== "S256") return fail("invalid_request", "PKCE with code_challenge_method=S256 is required");
  const codeChallenge = query.get("code_challenge") ?? "";
  if (!validChallenge(codeChallenge)) return fail("invalid_request", "code_challenge must be a base64url SHA-256 value");

  const requestedResource = query.get("resource");
  if (!requestedResource) {
    return fail("invalid_target", "resource is required: send the URL of the MCP server endpoint (RFC 8707)", "resource_missing");
  }
  const parsed = parseResource(requestedResource, issuer);
  if (!parsed) return fail("invalid_target", "resource must be an MCP endpoint of this hub");

  const id = newRequestId();
  await prisma.oAuthAuthorization.create({
    data: {
      id,
      clientId: client.id,
      redirectUri: requestedRedirect,
      codeChallenge,
      resource: parsed.resource,
      scope: (query.get("scope") ?? "").slice(0, 512),
      state,
      expiresAt: new Date(Date.now() + AUTHORIZATION_REQUEST_TTL_MS),
    },
  });
  await touchClient(client.id);
  logger.info("oauth.authorize_started", { clientId: client.id, source: client.source });
  return { kind: "consent", requestId: id };
}
