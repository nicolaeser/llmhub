import { joinBasePath } from "@/lib/mcp/base-url";
import { McpError } from "@/lib/mcp/errors";
import { checkServerUrl } from "@/lib/mcp/url-guard";
import type { HostedSessionLogin, McpFetch, McpHostedLogin } from "@/types/mcp";

export type HostedSessionTokens = Record<string, string>;

export type HostedSessionApplied = {
  headers: Record<string, string>;
  cookies: string[];
  query: Record<string, string>;
};

type CachedSession = { tokens: HostedSessionTokens; expiresAt: number };

type SessionState = {
  cached: Map<string, CachedSession>;
  pending: Map<string, Promise<HostedSessionTokens>>;
};

export const DEFAULT_SESSION_TTL_SECONDS = 3_600;
const LOGIN_TIMEOUT_MS = 15_000;
const MAX_LOGIN_BYTES = 256_000;
const MAX_TOKEN_CHARS = 8_192;
const MAX_CACHED_SESSIONS = 500;
const STATE_KEY = Symbol.for("llmhub.mcp.hosted-sessions");

function tokenValid(value: string): boolean {
  if (!value || value.length > MAX_TOKEN_CHARS || value.trim() !== value) return false;
  return ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}

function sessionState(): SessionState {
  const holder = globalThis as unknown as Record<symbol, SessionState>;
  holder[STATE_KEY] ??= { cached: new Map(), pending: new Map() };
  return holder[STATE_KEY];
}

export function forgetHostedSession(key: string): void {
  sessionState().cached.delete(key);
}

export function forgetAllHostedSessions(): void {
  const state = sessionState();
  state.cached.clear();
  state.pending.clear();
}

function filled(template: string, login: McpHostedLogin): string {
  return template.replace(/\{(username|password)\}/g, (_match, key: string) => (key === "username" ? login.username : login.password));
}

export function sessionLoginUrl(baseUrl: string, session: Pick<HostedSessionLogin, "path">): URL | null {
  if (!URL.canParse(baseUrl)) return null;
  const base = new URL(baseUrl);
  const url = new URL(base.origin);
  url.pathname = joinBasePath(base.pathname.replace(/\/+$/, ""), session.path);
  return url.origin === base.origin ? url : null;
}

function loginRequest(
  url: URL,
  session: HostedSessionLogin,
  login: McpHostedLogin,
): { url: string; headers: Record<string, string>; body?: string } {
  const fields = Object.entries(session.fields).map(([name, template]) => [name, filled(template, login)] as const);
  if (session.method === "GET") {
    for (const [name, value] of fields) url.searchParams.set(name, value);
    return { url: url.toString(), headers: { Accept: "application/json" } };
  }
  if (session.encoding === "form") {
    return {
      url: url.toString(),
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields.map(([name, value]) => [name, value])).toString(),
    };
  }
  return {
    url: url.toString(),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(Object.fromEntries(fields)),
  };
}

async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size <= MAX_LOGIN_BYTES) {
    const step = await reader.read();
    if (step.done) break;
    size += step.value.byteLength;
    chunks.push(step.value);
  }
  await reader.cancel().catch(() => undefined);
  if (size > MAX_LOGIN_BYTES) throw new McpError("MCP_RESPONSE_TOO_LARGE");
  return Buffer.concat(chunks).toString("utf8");
}

export function pointerValue(document: unknown, pointer: string): unknown {
  if (!pointer) return document;
  let current: unknown = document;
  for (const raw of pointer.split("/").slice(1)) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(current)) current = /^\d+$/.test(key) ? current[Number(key)] : undefined;
    else if (current && typeof current === "object")
      current = Object.hasOwn(current, key) ? (current as Record<string, unknown>)[key] : undefined;
    else return undefined;
  }
  return current;
}

function cookieValue(response: Response, name: string): string {
  const lines = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  for (const line of lines) {
    const pair = line.split(";")[0] ?? "";
    const equals = pair.indexOf("=");
    if (equals > 0 && pair.slice(0, equals).trim() === name) {
      const raw = pair
        .slice(equals + 1)
        .trim()
        .replace(/^"(.*)"$/, "$1");
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return "";
}

function tokenText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return "";
}

function readTokens(session: HostedSessionLogin, response: Response, text: string): HostedSessionTokens {
  let document: unknown;
  try {
    document = text ? JSON.parse(text) : undefined;
  } catch {
    document = undefined;
  }
  const tokens: HostedSessionTokens = {};
  for (const [key, source] of Object.entries(session.tokens)) {
    const value =
      source.from === "body"
        ? tokenText(pointerValue(document, source.name))
        : source.from === "header"
          ? (response.headers.get(source.name) ?? "")
          : cookieValue(response, source.name);
    if (!tokenValid(value)) throw new McpError("MCP_AUTH_FAILED");
    tokens[key] = value;
  }
  return tokens;
}

async function logIn(
  baseUrl: string,
  internal: boolean,
  session: HostedSessionLogin,
  login: McpHostedLogin,
  fetchImpl: McpFetch,
  signal: AbortSignal,
): Promise<HostedSessionTokens> {
  const url = sessionLoginUrl(baseUrl, session);
  if (!url) throw new McpError("MCP_URL_INVALID");
  const request = loginRequest(url, session, login);
  const verdict = checkServerUrl(request.url, internal);
  if (!verdict.ok) throw new McpError(verdict.code);
  if (new URL(request.url).origin !== new URL(baseUrl).origin) throw new McpError("MCP_URL_BLOCKED");
  const response = await fetchImpl(request.url, {
    method: session.method,
    headers: request.headers,
    ...(request.body !== undefined ? { body: request.body } : {}),
    signal: AbortSignal.any([signal, AbortSignal.timeout(LOGIN_TIMEOUT_MS)]),
  });
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => undefined);
    throw new McpError("MCP_AUTH_FAILED");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new McpError("MCP_HTTP_ERROR");
  }
  return readTokens(session, response, await readCapped(response));
}

function remember(key: string, entry: CachedSession): void {
  const { cached } = sessionState();
  cached.delete(key);
  cached.set(key, entry);
  while (cached.size > MAX_CACHED_SESSIONS) {
    const oldest = cached.keys().next().value;
    if (oldest === undefined) break;
    cached.delete(oldest);
  }
}

export async function hostedSessionTokens(
  baseUrl: string,
  internal: boolean,
  session: HostedSessionLogin,
  login: McpHostedLogin,
  fetchImpl: McpFetch,
  signal: AbortSignal,
  fresh = false,
  now = Date.now,
): Promise<HostedSessionTokens> {
  const state = sessionState();
  if (fresh) state.cached.delete(login.key);
  const cached = state.cached.get(login.key);
  if (cached && cached.expiresAt > now()) return cached.tokens;
  const running = state.pending.get(login.key);
  if (running) return running;
  const ttlMs = (session.ttlSeconds ?? DEFAULT_SESSION_TTL_SECONDS) * 1_000;
  const pending = logIn(baseUrl, internal, session, login, fetchImpl, signal)
    .then((tokens) => {
      remember(login.key, { tokens, expiresAt: now() + ttlMs });
      return tokens;
    })
    .finally(() => state.pending.delete(login.key));
  state.pending.set(login.key, pending);
  return pending;
}

export function cookieOctets(value: string): string {
  return value.replace(/[^\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]/gu, (char) => encodeURIComponent(char));
}

export function applySession(session: Pick<HostedSessionLogin, "apply">, tokens: HostedSessionTokens): HostedSessionApplied {
  const applied: HostedSessionApplied = { headers: {}, cookies: [], query: {} };
  for (const entry of session.apply) {
    const token = tokens[entry.source];
    if (token === undefined) continue;
    const value = `${entry.prefix ?? ""}${token}`;
    if (entry.in === "header") applied.headers[entry.name] = value;
    else if (entry.in === "cookie") applied.cookies.push(`${entry.name}=${cookieOctets(value)}`);
    else applied.query[entry.name] = value;
  }
  return applied;
}

export function sessionMarkers(session: Pick<HostedSessionLogin, "apply" | "tokens">): HostedSessionTokens {
  return Object.fromEntries(Object.keys(session.tokens).map((key) => [key, `<session:${key}>`]));
}
