import "server-only";
import { randomBytes } from "node:crypto";
import db from "@/lib/db/prisma";
import { digest } from "@/lib/crypto";
import { writeAudit } from "@/lib/audit";
import { requireActor } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { recordSecurityEvent, userActor } from "@/lib/auth/security-events";
import { requestMeta } from "@/lib/auth/session";
import { clientBucket, clientIp } from "@/lib/http/client-ip";
import { createKey } from "@/lib/keys/manage";
import { logger } from "@/lib/logging/logger";
import { resolveClient } from "@/lib/oauth/clients";
import {
  CODE_TTL_MS,
  OAUTH_PATHS,
  READ_SCOPE,
  REQUEST_TTL_MS,
  issuer,
  oauthUrl,
  parseScopes,
  resourceOf,
  resourceUrl,
  scopeString,
  scopesOf,
} from "@/lib/oauth/config";
import { OAuthError } from "@/lib/oauth/errors";
import { redirectHost, redirectKind, redirectMatches, withParams } from "@/lib/oauth/redirect-uri";
import { companyAllowsApps, oauthSettings } from "@/lib/oauth/settings";
import { allowRequest } from "@/lib/rate-limit/window";
import { consentApproveSchema, consentRequestSchema } from "@/schemas/oauth";
import type { AuthenticatedSession } from "@/types/auth";
import type { McpFetch } from "@/types/mcp";
import type { AuthorizeOutcome, ConsentDecision, ConsentKeyOption, ConsentView, OAuthErrorCode } from "@/types/oauth";

export const AUTHORIZE_LIMIT_PER_CLIENT = 60;
const AUTHORIZE_WINDOW_MS = 60 * 1000;
const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const MAX_STATE_LENGTH = 1024;
const KEY_ALIAS_MAX = 80;

export function newHandle(): string {
  return randomBytes(32).toString("base64url");
}

function page(error: OAuthErrorCode, detail: string): AuthorizeOutcome {
  return { kind: "page", error, detail };
}

function redirectError(redirectUri: string, state: string, error: OAuthErrorCode, description: string): AuthorizeOutcome {
  return {
    kind: "redirect",
    url: withParams(redirectUri, { error, error_description: description, state, iss: issuer() }),
  };
}

function single(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  if (values.length > 1) return null;
  return values[0] ?? "";
}

export async function beginAuthorization(
  params: URLSearchParams,
  headers: Headers,
  options: { fetch?: McpFetch; now?: Date } = {},
): Promise<AuthorizeOutcome> {
  const now = options.now ?? new Date();
  const allowed = await allowRequest(`oauth-authorize:${clientBucket(clientIp(headers))}`, AUTHORIZE_LIMIT_PER_CLIENT, AUTHORIZE_WINDOW_MS);
  if (!allowed) return page("temporarily_unavailable", "too many authorization requests");
  const clientId = single(params, "client_id");
  if (!clientId) return page("invalid_client", "client_id is missing");
  let client;
  try {
    client = await resolveClient(clientId, { fetch: options.fetch, now });
  } catch (err) {
    if (err instanceof OAuthError) return page("invalid_client", err.description);
    throw err;
  }
  if (!client || client.revoked) return page("invalid_client", "unknown client");
  const redirectUri = single(params, "redirect_uri");
  if (!redirectUri) return page("invalid_redirect_uri", "redirect_uri is missing");
  if (!redirectMatches(client.redirectUris, redirectUri)) return page("invalid_redirect_uri", "redirect_uri is not registered for this client");
  const state = single(params, "state");
  if (state === null || state.length > MAX_STATE_LENGTH) return page("invalid_request", "state is invalid");
  const fail = (error: OAuthErrorCode, description: string) => redirectError(redirectUri, state, error, description);
  const settings = await oauthSettings();
  if (!settings.enabled) return fail("access_denied", "OAuth sign-in is turned off on this hub");
  if (single(params, "response_type") !== "code") return fail("unsupported_response_type", "response_type must be code");
  const challenge = single(params, "code_challenge") ?? "";
  if (single(params, "code_challenge_method") !== "S256" || !CODE_CHALLENGE.test(challenge)) {
    return fail("invalid_request", "PKCE with code_challenge_method S256 is required");
  }
  const resources = params.getAll("resource");
  if (resources.length !== 1) return fail("invalid_target", "exactly one resource is required");
  const resource = resourceOf(resources[0]!);
  if (!resource) return fail("invalid_target", "resource is not an MCP endpoint of this hub");
  const scopes = parseScopes(single(params, "scope") ?? "");
  if (!scopes) return fail("invalid_scope", "unknown scope");
  const handle = newHandle();
  await db.orm.public.OAuthAuthorization.create({
    id: digest(handle),
    clientId: client.id,
    redirectUri,
    state,
    codeChallenge: challenge,
    resource: resourceUrl(resource),
    scope: scopeString(scopes),
    expiresAt: new Date(now.getTime() + REQUEST_TTL_MS),
    createdAt: now,
  });
  return { kind: "redirect", url: `${oauthUrl(OAUTH_PATHS.consent)}?request=${handle}` };
}

type RequestRow = NonNullable<Awaited<ReturnType<typeof loadRequest>>>;

async function loadRequest(handle: string) {
  return db.orm.public.OAuthAuthorization.where({ id: digest(handle) })
    .include("client", (client) => client.select("id", "kind", "name", "uri", "host", "redirectUris", "revokedAt"))
    .first();
}

async function openRequest(raw: unknown, now: Date): Promise<RequestRow> {
  const parsed = consentRequestSchema.safeParse(raw);
  if (!parsed.success) throw new Error("OAUTH_REQUEST_INVALID");
  const row = await loadRequest(parsed.data.request);
  if (!row || row.codeHash || row.expiresAt <= now || !row.client || row.client.revokedAt) throw new Error("OAUTH_REQUEST_INVALID");
  return row;
}

export async function eligibleKeys(session: AuthenticatedSession, now = new Date()): Promise<ConsentKeyOption[]> {
  const rows = await db.orm.public.VirtualKey.where({ userId: session.user.id, blocked: false })
    .where((key, { fns }) => fns.or(key.expiresAt.isNull(), key.expiresAt.gt(now)))
    .where((key) => key.connectShare.none())
    .select("id", "keyAlias", "prefix", "orgId")
    .include("org", (org) => org.select("alias", "oauthApps"))
    .orderBy((key) => key.createdAt.desc())
    .all();
  const company = session.user.orgId;
  return rows
    .filter((row) => (company ? row.orgId === company : true))
    .filter((row) => !row.org || row.org.oauthApps)
    .map((row) => ({ id: row.id, alias: row.keyAlias, prefix: row.prefix, company: row.org?.alias ?? "" }));
}

async function assertAllowed(session: AuthenticatedSession): Promise<void> {
  const settings = await oauthSettings();
  if (!settings.enabled) throw new Error("OAUTH_DISABLED");
  if (!(await companyAllowsApps(session.user.orgId))) throw new Error("OAUTH_DISABLED");
}

export function consentHost(row: Pick<RequestRow, "redirectUri"> & { client: { kind: string; id: string; host: string } | null }): string {
  if (!row.client) return "";
  if (row.client.kind === "metadata") return new URL(row.client.id).hostname.toLowerCase();
  return redirectHost(row.redirectUri);
}

const CONSENT_FAILURES = new Set(["OAUTH_REQUEST_INVALID", "OAUTH_DISABLED"]);

export function consentFailure(err: unknown): string {
  if (err instanceof Error && CONSENT_FAILURES.has(err.message)) return err.message;
  throw err;
}

export async function loadConsent(raw: unknown, now = new Date()): Promise<ConsentView> {
  const session = await requireActor();
  await assertAllowed(session);
  const row = await openRequest(raw, now);
  const resource = resourceOf(row.resource);
  if (!resource || !row.client) throw new Error("OAUTH_REQUEST_INVALID");
  return {
    request: (raw as { request: string }).request,
    client: {
      name: row.client.name,
      kind: row.client.kind === "metadata" ? "metadata" : "dynamic",
      host: consentHost(row),
      uri: row.client.uri,
      redirectHost: redirectHost(row.redirectUri),
      loopback: redirectKind(row.redirectUri) === "loopback",
    },
    resource,
    resourceUrl: row.resource,
    scopes: scopesOf(row.scope),
    keys: await eligibleKeys(session, now),
    canCreateKey: hasPerm(session.permissions, PERMISSIONS.KEYS_MANAGE),
    account: { username: session.user.username, email: session.user.email },
  };
}

async function chosenKey(
  session: AuthenticatedSession,
  input: { keyId: string; newKeyAlias: string },
  clientName: string,
  now: Date,
): Promise<string> {
  if (input.keyId) {
    const keys = await eligibleKeys(session, now);
    if (!keys.some((key) => key.id === input.keyId)) throw new Error("OAUTH_KEY_NOT_ALLOWED");
    return input.keyId;
  }
  if (!hasPerm(session.permissions, PERMISSIONS.KEYS_MANAGE)) throw new Error("FORBIDDEN");
  const alias = (input.newKeyAlias || clientName || "OAuth app").slice(0, KEY_ALIAS_MAX);
  const created = await createKey({ alias });
  return created.key.token_id;
}

export async function approveConsent(raw: unknown, now = new Date()): Promise<ConsentDecision> {
  const session = await requireActor();
  const parsed = consentApproveSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const input = parsed.data;
  if (!input.keyId && !input.newKeyAlias) throw new Error("VALIDATION");
  await assertAllowed(session);
  const row = await openRequest(input, now);
  const keyId = await chosenKey(session, input, row.client?.name ?? "", now);
  const code = newHandle();
  const scope = input.readOnly ? READ_SCOPE : row.scope;
  const updated = await db.orm.public.OAuthAuthorization.where({ id: row.id, codeHash: null })
    .where((request) => request.expiresAt.gt(now))
    .updateAndCount({
      userId: session.user.id,
      keyId,
      scope,
      codeHash: digest(code),
      expiresAt: new Date(now.getTime() + CODE_TTL_MS),
    });
  if (updated !== 1) throw new Error("OAUTH_REQUEST_INVALID");
  await writeAudit({
    actor: session.user.id,
    action: "oauth.consent",
    objectType: "oauth_client",
    objectId: row.clientId,
    after: { keyId, resource: row.resource, scope, host: consentHost(row) },
  });
  await recordSecurityEvent(session.user.id, userActor(session.user.id), "oauth_app.connected", (await requestMeta()).ipAddress);
  logger.info("oauth.consent", { clientId: row.clientId, userId: session.user.id, keyId });
  return { redirect: withParams(row.redirectUri, { code, state: row.state, iss: issuer() }) };
}

export async function denyConsent(raw: unknown, now = new Date()): Promise<ConsentDecision> {
  const session = await requireActor();
  const row = await openRequest(raw, now);
  await db.orm.public.OAuthAuthorization.where({ id: row.id, codeHash: null }).deleteAndCount();
  logger.info("oauth.consent_denied", { clientId: row.clientId, userId: session.user.id });
  return {
    redirect: withParams(row.redirectUri, {
      error: "access_denied",
      error_description: "the user denied the request",
      state: row.state,
      iss: issuer(),
    }),
  };
}
