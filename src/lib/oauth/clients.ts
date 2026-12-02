import "server-only";
import db from "@/lib/db/prisma";
import { digest } from "@/lib/crypto";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { guardedFetch } from "@/lib/mcp/transport";
import { checkServerUrl } from "@/lib/mcp/url-guard";
import { textList } from "@/lib/utils/lists";
import { allowRequest } from "@/lib/rate-limit/window";
import {
  CLIENT_METADATA_DEFAULT_CACHE_MS,
  CLIENT_METADATA_FAILURE_BACKOFF_MS,
  CLIENT_METADATA_FETCH_LIMIT,
  CLIENT_METADATA_MAX_BYTES,
  CLIENT_METADATA_MAX_CACHE_MS,
  CLIENT_METADATA_MIN_CACHE_MS,
  CLIENT_METADATA_TIMEOUT_MS,
  MAX_CLIENT_NAME,
  MAX_REDIRECT_URIS,
  MAX_URI_LENGTH,
  REGISTER_LIMIT,
} from "@/lib/oauth/constants";
import { OAuthError } from "@/lib/oauth/http";
import { redirectKind } from "@/lib/oauth/redirect-uri";
import { newClientSecret, newRegisteredClientId } from "@/lib/oauth/tokens";
import type {
  OAuthClientMetadata,
  OAuthClientMetadataInput,
  OAuthClientRecord,
  OAuthClientSource,
  OAuthTokenAuthMethod,
} from "@/types/oauth";

const LOGO_MAX_BYTES = 64 * 1024;
const LOGO_TTL_MS = 60 * 60 * 1000;
const LOGO_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const LOGO_CACHE_LIMIT = 200;
const GRANT_TYPES = new Set(["authorization_code", "refresh_token"]);
const SECRET_METHODS = new Set<OAuthTokenAuthMethod>(["client_secret_post", "client_secret_basic"]);

const FAILED_DOCUMENT_LIMIT = 1000;

const logos = new Map<string, { value: string; until: number }>();
const pendingDocuments = new Map<string, Promise<OAuthClientRecord>>();
const failedDocuments = new Map<string, number>();

function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  let out = "";
  for (const char of value.normalize("NFC")) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code < 0xa0) || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) continue;
    out += char;
  }
  return out.trim().slice(0, max);
}

function httpsUri(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_URI_LENGTH || !URL.canParse(value)) return "";
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password ? url.toString() : "";
}

function stringList(value: unknown): string[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new OAuthError("invalid_client_metadata", "lists must hold strings");
  }
  return value as string[];
}

function authMethodOf(value: unknown, source: OAuthClientSource): OAuthTokenAuthMethod {
  if (value === undefined || value === "none") return "none";
  if (source === "registered" && (value === "client_secret_post" || value === "client_secret_basic")) return value;
  throw new OAuthError("invalid_client_metadata", "token_endpoint_auth_method is not supported");
}

export function parseClientMetadata(raw: unknown, source: OAuthClientSource): OAuthClientMetadata {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new OAuthError("invalid_client_metadata", "client metadata must be a JSON object");
  }
  const input = raw as OAuthClientMetadataInput;
  const redirectUris = stringList(input.redirect_uris) ?? [];
  if (!redirectUris.length || redirectUris.length > MAX_REDIRECT_URIS) {
    throw new OAuthError("invalid_redirect_uri", `register between 1 and ${MAX_REDIRECT_URIS} redirect_uris`);
  }
  if (redirectUris.some((uri) => !redirectKind(uri))) {
    throw new OAuthError("invalid_redirect_uri", "redirect URIs must use https, a loopback http address, or an app scheme");
  }
  const grantTypes = stringList(input.grant_types) ?? ["authorization_code"];
  if (!grantTypes.includes("authorization_code") || grantTypes.some((grant) => !GRANT_TYPES.has(grant))) {
    throw new OAuthError("invalid_client_metadata", "only authorization_code and refresh_token are supported");
  }
  const responseTypes = stringList(input.response_types) ?? ["code"];
  if (responseTypes.length !== 1 || responseTypes[0] !== "code") {
    throw new OAuthError("invalid_client_metadata", "only the code response type is supported");
  }
  const name = cleanText(input.client_name, MAX_CLIENT_NAME);
  if (source === "metadata" && !name) throw new OAuthError("invalid_client_metadata", "client_name is required");
  return {
    name,
    uri: httpsUri(input.client_uri),
    logoUri: httpsUri(input.logo_uri),
    redirectUris: [...new Set(redirectUris)],
    grantTypes: [...new Set(grantTypes)],
    tokenAuthMethod: authMethodOf(input.token_endpoint_auth_method, source),
  };
}

function neverUsedRegistrations() {
  return db.orm.public.OAuthClient.where({ source: "registered", lastUsedAt: null }).where((client) => client.grants.none());
}

async function makeRoomForRegistration(): Promise<void> {
  const { waiting } = await neverUsedRegistrations().aggregate((aggregate) => ({ waiting: aggregate.count() }));
  const excess = waiting - REGISTER_LIMIT.neverUsed + 1;
  if (excess <= 0) return;
  const oldest = await neverUsedRegistrations()
    .orderBy((client) => client.createdAt.asc())
    .limit(excess)
    .select("id")
    .all();
  const ids = oldest.map((row) => row.id);
  const evicted = await neverUsedRegistrations()
    .where((client) => client.id.in(ids))
    .deleteAndCount();
  logger.warn("oauth.registrations_evicted", { count: evicted });
}

export async function registerClient(raw: unknown, clientKey: string) {
  if (!(await allowRequest(`oauth-register:${clientKey}`, REGISTER_LIMIT.perClient, REGISTER_LIMIT.windowMs))) throw new Error("RATE_LIMITED");
  const metadata = parseClientMetadata(raw, "registered");
  await makeRoomForRegistration();
  const id = newRegisteredClientId();
  const secret = SECRET_METHODS.has(metadata.tokenAuthMethod) ? newClientSecret() : "";
  const row = await db.orm.public.OAuthClient.select("createdAt").create({
    id,
    source: "registered",
    name: metadata.name,
    uri: metadata.uri,
    logoUri: metadata.logoUri,
    redirectUris: metadata.redirectUris,
    grantTypes: metadata.grantTypes,
    tokenAuthMethod: metadata.tokenAuthMethod,
    secretHash: secret ? digest(secret) : "",
  });
  logger.info("oauth.client_registered", { clientId: id, redirects: metadata.redirectUris.length, authMethod: metadata.tokenAuthMethod });
  return {
    client_id: id,
    client_id_issued_at: Math.floor(row.createdAt.getTime() / 1000),
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_name: metadata.name || undefined,
    client_uri: metadata.uri || undefined,
    logo_uri: metadata.logoUri || undefined,
    redirect_uris: metadata.redirectUris,
    grant_types: metadata.grantTypes,
    response_types: ["code"],
    token_endpoint_auth_method: metadata.tokenAuthMethod,
  };
}

export function isMetadataClientId(clientId: string): boolean {
  if (clientId.length > MAX_URI_LENGTH || !clientId.startsWith("https://") || !URL.canParse(clientId)) return false;
  const url = new URL(clientId);
  if (url.username || url.password || url.hash || clientId.includes("#")) return false;
  if (url.pathname === "/" || !url.pathname) return false;
  if (url.pathname.split("/").some((segment) => segment === "." || segment === ".." || /^%2e{1,2}$/i.test(segment))) return false;
  return url.toString() === clientId && checkServerUrl(clientId, false).ok;
}

function cacheMs(header: string | null): number {
  const value = (header ?? "").toLowerCase();
  if (/no-store|no-cache/.test(value)) return CLIENT_METADATA_MIN_CACHE_MS;
  const age = /(?:^|,)\s*max-age\s*=\s*(\d+)/.exec(value);
  const ms = age ? Number(age[1]) * 1000 : CLIENT_METADATA_DEFAULT_CACHE_MS;
  return Math.min(CLIENT_METADATA_MAX_CACHE_MS, Math.max(CLIENT_METADATA_MIN_CACHE_MS, ms));
}

async function readCappedBytes(res: Response, limit: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > limit) {
    await res.body.cancel().catch(() => undefined);
    throw new Error("TOO_LARGE");
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new Error("TOO_LARGE");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function fetchMetadataDocument(clientId: string): Promise<OAuthClientRecord> {
  const res = await guardedFetch(false)(clientId, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(CLIENT_METADATA_TIMEOUT_MS),
  });
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    throw new OAuthError("invalid_client", `client metadata document answered ${res.status}`);
  }
  let document: unknown;
  try {
    document = JSON.parse(Buffer.from(await readCappedBytes(res, CLIENT_METADATA_MAX_BYTES)).toString("utf8"));
  } catch {
    throw new OAuthError("invalid_client", "client metadata document is not valid JSON within 5 KB");
  }
  if (!document || typeof document !== "object" || (document as { client_id?: unknown }).client_id !== clientId) {
    throw new OAuthError("invalid_client", "client_id in the metadata document does not match its URL");
  }
  const metadata = parseClientMetadata(document, "metadata");
  const data = {
    source: "metadata",
    name: metadata.name,
    uri: metadata.uri,
    logoUri: metadata.logoUri,
    redirectUris: metadata.redirectUris,
    grantTypes: metadata.grantTypes,
    tokenAuthMethod: "none",
    secretHash: "",
    metadataExpiresAt: new Date(Date.now() + cacheMs(res.headers.get("cache-control"))),
  };
  const row = await db.orm.public.OAuthClient.upsert({ create: { id: clientId, ...data }, update: data });
  return recordOf(row);
}

function recordOf(row: {
  id: string;
  source: string;
  name: string;
  uri: string;
  logoUri: string;
  redirectUris: readonly (string | null)[] | null;
  grantTypes: readonly (string | null)[] | null;
  tokenAuthMethod: string;
  secretHash: string;
}): OAuthClientRecord {
  const method = row.tokenAuthMethod;
  return {
    id: row.id,
    source: row.source === "metadata" ? "metadata" : "registered",
    name: row.name,
    uri: row.uri,
    logoUri: row.logoUri,
    redirectUris: textList(row.redirectUris),
    grantTypes: textList(row.grantTypes),
    tokenAuthMethod: method === "client_secret_post" || method === "client_secret_basic" ? method : "none",
    secretHash: row.secretHash,
  };
}

export async function findClient(clientId: string): Promise<OAuthClientRecord | null> {
  if (!clientId || clientId.length > MAX_URI_LENGTH) return null;
  const row = await db.orm.public.OAuthClient.first({ id: clientId });
  return row ? recordOf(row) : null;
}

function recentlyFailed(clientId: string, now: number): boolean {
  const until = failedDocuments.get(clientId);
  if (until === undefined) return false;
  if (until > now) return true;
  failedDocuments.delete(clientId);
  return false;
}

function rememberFailure(clientId: string, now: number): void {
  if (failedDocuments.size >= FAILED_DOCUMENT_LIMIT) {
    for (const [id, until] of failedDocuments) if (until <= now) failedDocuments.delete(id);
    if (failedDocuments.size >= FAILED_DOCUMENT_LIMIT) failedDocuments.delete(failedDocuments.keys().next().value!);
  }
  failedDocuments.set(clientId, now + CLIENT_METADATA_FAILURE_BACKOFF_MS);
}

async function mayFetchDocument(clientKey: string): Promise<boolean> {
  const { perClient, overall, windowMs } = CLIENT_METADATA_FETCH_LIMIT;
  if (!(await allowRequest(`oauth-client-metadata:${clientKey}`, perClient, windowMs))) return false;
  return allowRequest("oauth-client-metadata:all", overall, windowMs);
}

export async function resolveClient(clientId: string, clientKey: string): Promise<OAuthClientRecord | null> {
  if (!clientId || clientId.length > MAX_URI_LENGTH) return null;
  const row = await db.orm.public.OAuthClient.first({ id: clientId });
  if (row && (row.source !== "metadata" || (row.metadataExpiresAt && row.metadataExpiresAt > new Date()))) {
    return recordOf(row);
  }
  if (!isMetadataClientId(clientId)) return null;
  const running = pendingDocuments.get(clientId);
  if (running) return running;
  const now = Date.now();
  if (recentlyFailed(clientId, now)) throw new OAuthError("invalid_client", "client metadata document could not be loaded recently");
  if (!(await mayFetchDocument(clientKey))) {
    if (row) return recordOf(row);
    throw new OAuthError("temporarily_unavailable", "too many client metadata documents to load right now", 429);
  }
  const load = fetchMetadataDocument(clientId).finally(() => pendingDocuments.delete(clientId));
  pendingDocuments.set(clientId, load);
  try {
    return await load;
  } catch (err) {
    rememberFailure(clientId, now);
    logger.warn("oauth.client_metadata_failed", { host: new URL(clientId).host, ...errorFields(err) });
    if (err instanceof OAuthError) throw err;
    throw new OAuthError("invalid_client", "client metadata document could not be loaded");
  }
}

export function forgetClientMetadataFailures(): void {
  failedDocuments.clear();
}

export async function touchClient(clientId: string): Promise<void> {
  await db.orm.public.OAuthClient.where({ id: clientId }).updateAndCount({ lastUsedAt: new Date() });
}

export async function clientLogo(client: Pick<OAuthClientRecord, "source" | "logoUri">): Promise<string> {
  if (client.source !== "metadata" || !client.logoUri) return "";
  const cached = logos.get(client.logoUri);
  if (cached && cached.until > Date.now()) return cached.value;
  let value = "";
  try {
    const res = await guardedFetch(false)(client.logoUri, {
      method: "GET",
      headers: { accept: "image/png, image/jpeg, image/webp, image/gif" },
      signal: AbortSignal.timeout(CLIENT_METADATA_TIMEOUT_MS),
    });
    const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (res.status === 200 && LOGO_TYPES.has(type)) {
      value = `data:${type};base64,${Buffer.from(await readCappedBytes(res, LOGO_MAX_BYTES)).toString("base64")}`;
    } else {
      await res.body?.cancel().catch(() => undefined);
    }
  } catch {
    value = "";
  }
  if (logos.size >= LOGO_CACHE_LIMIT) logos.clear();
  logos.set(client.logoUri, { value, until: Date.now() + LOGO_TTL_MS });
  return value;
}
