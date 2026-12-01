import "server-only";
import { randomBytes } from "node:crypto";
import db from "@/lib/db/prisma";
import { asStringArray } from "@/lib/gateway/core";
import { clientBucket, clientIp } from "@/lib/http/client-ip";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { readLimitedText } from "@/lib/mcp/sse";
import { guardedFetch } from "@/lib/mcp/transport";
import { METADATA_FRESH_MS, METADATA_STALE_MS, parseScopes } from "@/lib/oauth/config";
import { OAuthError } from "@/lib/oauth/errors";
import { redirectHost } from "@/lib/oauth/redirect-uri";
import { oauthSettings } from "@/lib/oauth/settings";
import { allowRequest } from "@/lib/rate-limit/window";
import { parseJsonOrNull } from "@/lib/utils/json";
import { cancelQuietly } from "@/lib/utils/streams";
import { clientMetadataSchema, metadataDocumentSchema } from "@/schemas/oauth";
import type { McpFetch } from "@/types/mcp";
import type { OAuthClientKind, OAuthClientRecord } from "@/types/oauth";
import type { z } from "zod";

export const METADATA_MAX_BYTES = 64 * 1024;
export const METADATA_TIMEOUT_MS = 5_000;
export const REGISTER_LIMIT_PER_CLIENT = 10;
export const REGISTER_LIMIT_GLOBAL = 200;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const SUPPORTED_GRANTS = new Set(["authorization_code", "refresh_token"]);
const DYNAMIC_ID_BYTES = 18;

type ClientMetadata = z.infer<typeof clientMetadataSchema>;

type ClientRow = {
  id: string;
  kind: string;
  name: string;
  uri: string;
  logoUri: string;
  redirectUris: readonly (string | null)[] | null;
  host: string;
  revokedAt: Date | null;
  fetchedAt: Date | null;
};

export function isMetadataClientId(clientId: string): boolean {
  if (!URL.canParse(clientId)) return false;
  const url = new URL(clientId);
  return url.protocol === "https:" && url.pathname !== "/" && !url.hash && !url.username && !url.password;
}

function kindOf(value: string): OAuthClientKind {
  return value === "metadata" ? "metadata" : "dynamic";
}

function recordOf(row: ClientRow): OAuthClientRecord {
  return {
    id: row.id,
    kind: kindOf(row.kind),
    name: row.name,
    uri: row.uri,
    logoUri: row.logoUri,
    redirectUris: asStringArray(row.redirectUris),
    host: row.host,
    revoked: row.revokedAt !== null,
  };
}

export function clientHost(kind: OAuthClientKind, id: string, redirectUris: readonly string[]): string {
  if (kind === "metadata") return new URL(id).hostname.toLowerCase();
  return [...new Set(redirectUris.map(redirectHost).filter(Boolean))].join(", ");
}

function checkPublicClient(metadata: ClientMetadata): void {
  const grants = metadata.grant_types ?? ["authorization_code"];
  if (!grants.includes("authorization_code") || grants.some((grant) => !SUPPORTED_GRANTS.has(grant))) {
    throw new OAuthError("invalid_client_metadata", "grant_types must be authorization_code with optional refresh_token");
  }
  const responses = metadata.response_types ?? ["code"];
  if (responses.length !== 1 || responses[0] !== "code") {
    throw new OAuthError("invalid_client_metadata", "response_types must be [\"code\"]");
  }
  if (metadata.scope !== undefined && parseScopes(metadata.scope) === null) {
    throw new OAuthError("invalid_client_metadata", "unknown scope");
  }
}

function metadataError(err: z.ZodError): OAuthError {
  const issue = err.issues[0];
  const field = issue?.path[0];
  if (field === "redirect_uris") return new OAuthError("invalid_redirect_uri", "redirect_uris must hold 1 to 10 valid redirect URIs");
  return new OAuthError("invalid_client_metadata", typeof field === "string" ? `invalid ${field}` : "invalid client metadata");
}

function grantTypes(metadata: ClientMetadata): string[] {
  return metadata.grant_types?.length ? metadata.grant_types : ["authorization_code", "refresh_token"];
}

export async function registerClient(body: unknown, headers: Headers, now = new Date()) {
  const settings = await oauthSettings();
  if (!settings.enabled || !settings.registration) {
    throw new OAuthError("access_denied", "dynamic client registration is turned off", 403);
  }
  const bucket = clientBucket(clientIp(headers));
  const [perClient, overall] = await Promise.all([
    allowRequest(`oauth-register:${bucket}`, REGISTER_LIMIT_PER_CLIENT, REGISTER_WINDOW_MS),
    allowRequest("oauth-register", REGISTER_LIMIT_GLOBAL, REGISTER_WINDOW_MS),
  ]);
  if (!perClient || !overall) throw new OAuthError("slow_down", "too many client registrations", 429);
  const parsed = clientMetadataSchema.safeParse(body);
  if (!parsed.success) throw metadataError(parsed.error);
  const metadata = parsed.data;
  checkPublicClient(metadata);
  const id = `mcp_${randomBytes(DYNAMIC_ID_BYTES).toString("base64url")}`;
  const name = metadata.client_name?.trim() || "";
  const row = await db.orm.public.OAuthClient.create({
    id,
    kind: "dynamic",
    name,
    uri: metadata.client_uri ?? "",
    logoUri: metadata.logo_uri ?? "",
    redirectUris: metadata.redirect_uris,
    host: clientHost("dynamic", id, metadata.redirect_uris),
    softwareId: metadata.software_id ?? "",
    softwareVersion: metadata.software_version ?? "",
    createdAt: now,
  });
  logger.info("oauth.client_registered", { clientId: row.id, kind: "dynamic", redirects: metadata.redirect_uris.length });
  return {
    client_id: row.id,
    client_id_issued_at: Math.floor(row.createdAt.getTime() / 1000),
    ...(name ? { client_name: name } : {}),
    ...(row.uri ? { client_uri: row.uri } : {}),
    ...(row.logoUri ? { logo_uri: row.logoUri } : {}),
    redirect_uris: asStringArray(row.redirectUris),
    grant_types: grantTypes(metadata),
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    ...(metadata.scope ? { scope: metadata.scope } : {}),
  };
}

async function fetchMetadataDocument(clientId: string, fetch: McpFetch): Promise<ClientMetadata> {
  const res = await fetch(clientId, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!res.ok) {
    await cancelQuietly(res.body);
    throw new OAuthError("invalid_client", `client metadata document answered ${res.status}`);
  }
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > METADATA_MAX_BYTES) {
    await cancelQuietly(res.body);
    throw new OAuthError("invalid_client", "client metadata document is too large");
  }
  const text = await readLimitedText(res, METADATA_MAX_BYTES);
  const parsed = metadataDocumentSchema.safeParse(parseJsonOrNull(text));
  if (!parsed.success) throw new OAuthError("invalid_client", "client metadata document is invalid");
  if (parsed.data.client_id !== clientId) throw new OAuthError("invalid_client", "client metadata document names another client_id");
  const method = parsed.data.token_endpoint_auth_method ?? "none";
  if (method !== "none") throw new OAuthError("invalid_client", "only public clients (token_endpoint_auth_method none) are supported");
  checkPublicClient(parsed.data);
  return parsed.data;
}

async function refreshMetadataClient(clientId: string, cached: ClientRow | null, fetch: McpFetch, now: Date): Promise<OAuthClientRecord> {
  let metadata: ClientMetadata;
  try {
    metadata = await fetchMetadataDocument(clientId, fetch);
  } catch (err) {
    const usable = cached?.fetchedAt && now.getTime() - cached.fetchedAt.getTime() < METADATA_STALE_MS;
    logger.warn("oauth.client_metadata_failed", {
      host: new URL(clientId).hostname,
      cached: Boolean(usable),
      ...(err instanceof OAuthError ? { code: err.code, detail: err.description } : errorFields(err)),
    });
    if (cached && usable) return recordOf(cached);
    if (err instanceof OAuthError) throw err;
    throw new OAuthError("invalid_client", "client metadata document could not be fetched");
  }
  const fields = {
    kind: "metadata",
    name: metadata.client_name?.trim() || "",
    uri: metadata.client_uri ?? "",
    logoUri: metadata.logo_uri ?? "",
    redirectUris: metadata.redirect_uris,
    host: clientHost("metadata", clientId, metadata.redirect_uris),
    softwareId: metadata.software_id ?? "",
    softwareVersion: metadata.software_version ?? "",
    fetchedAt: now,
  };
  const row = await db.orm.public.OAuthClient.upsert({ create: { id: clientId, ...fields, createdAt: now }, update: fields });
  return recordOf(row);
}

export async function resolveClient(
  clientId: string,
  options: { fetch?: McpFetch; now?: Date; refresh?: boolean } = {},
): Promise<OAuthClientRecord | null> {
  if (!clientId || clientId.length > 2048) return null;
  const now = options.now ?? new Date();
  const row = await db.orm.public.OAuthClient.where({ id: clientId }).first();
  if (row?.revokedAt) return recordOf(row);
  if (!isMetadataClientId(clientId)) return row && kindOf(row.kind) === "dynamic" ? recordOf(row) : null;
  const fresh = row?.fetchedAt && now.getTime() - row.fetchedAt.getTime() < METADATA_FRESH_MS;
  if (row && fresh && !options.refresh) return recordOf(row);
  return refreshMetadataClient(clientId, row, options.fetch ?? guardedFetch(false), now);
}

export async function knownClient(clientId: string): Promise<OAuthClientRecord | null> {
  if (!clientId || clientId.length > 2048) return null;
  const row = await db.orm.public.OAuthClient.where({ id: clientId }).first();
  return row ? recordOf(row) : null;
}
