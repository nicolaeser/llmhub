import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import { sameSite } from "@/lib/mcp/docs-login";
import { cancelQuietly } from "@/lib/utils/streams";
import type {
  McpDocsFetchDeps,
  McpDocsFetchFailure,
  McpDocsFetchOptions,
  McpDocsFetchOutcome,
  McpDocsFetchPolicy,
  McpDocsReason,
} from "@/types/mcp-docs";
import type {
  McpDocsAuth,
  McpDocsCookie,
  McpDocsJar,
  McpDocsResponse,
  McpDocsSession,
  McpFetch,
  McpLinkedDocument,
} from "@/types/mcp";

export const MAX_LINKED_DOCS_BYTES = 8_000_000;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 3;
const MAX_COOKIES = 50;
const MAX_COOKIE_BYTES = 4096;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const NO_AUTH: McpDocsAuth = { type: "none", name: "", secret: "" };
const SKIPPED_TAGS = new Set(["script", "style", "noscript", "svg", "head", "template", "iframe"]);
const BREAK_TAGS = new Set([
  "br",
  "p",
  "div",
  "li",
  "tr",
  "pre",
  "section",
  "article",
  "table",
  "ul",
  "ol",
  "dt",
  "dd",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);
const ENTITIES: Record<string, string> = { nbsp: " ", lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
const HTML_START = /^\s*<(?:!doctype\s+html|html)\b/i;

export function docsLink(docs: string): string | null {
  const value = docs.trim();
  if (!/^https?:\/\/\S+$/i.test(value) || !URL.canParse(value)) return null;
  return value;
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#x")) return String.fromCodePoint(Math.min(Number.parseInt(lower.slice(2), 16), 0x10ffff));
    if (lower.startsWith("#")) return String.fromCodePoint(Math.min(Number.parseInt(lower.slice(1), 10), 0x10ffff));
    return ENTITIES[lower] ?? match;
  });
}

export function htmlText(html: string): string {
  let out = "";
  let skipping = "";
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    const chunk = open < 0 ? html.slice(at) : html.slice(at, open);
    if (!skipping) out += chunk;
    if (open < 0) break;
    const close = html.indexOf(">", open);
    if (close < 0) break;
    const tag = html.slice(open, close + 1);
    const match = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9]*)/.exec(tag);
    const name = match?.[2]?.toLowerCase() ?? "";
    const closing = match?.[1] === "/";
    if (skipping) {
      if (closing && name === skipping) skipping = "";
    } else if (!closing && SKIPPED_TAGS.has(name) && !tag.endsWith("/>")) {
      skipping = name;
    } else {
      out += BREAK_TAGS.has(name) ? "\n" : " ";
    }
    at = close + 1;
  }
  return decodeEntities(out)
    .replace(/[ \t\f\r\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function isHtml(contentType: string, text: string): boolean {
  return /html/i.test(contentType) || HTML_START.test(text);
}

async function readUpTo(response: Response, limit: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    size += step.value.byteLength;
    if (size > limit) {
      await cancelQuietly(reader);
      throw new Error("MCP_BUILDER_FETCH_SIZE");
    }
    chunks.push(step.value);
  }
  return Buffer.concat(chunks);
}

function sendsCookieHeader(auth: McpDocsAuth): boolean {
  return auth.type === "cookie" || (auth.type === "header" && auth.name.toLowerCase() === "cookie");
}

function keepCookie(jar: McpDocsJar, cookie: McpDocsCookie): void {
  const key = `${cookie.path}\n${cookie.name}`;
  if (!jar.has(key) && jar.size >= MAX_COOKIES) return;
  jar.set(key, cookie);
}

export function docsJar(auth: McpDocsAuth): McpDocsJar {
  const jar: McpDocsJar = new Map();
  if (!sendsCookieHeader(auth)) return jar;
  for (const part of auth.secret.split(";")) {
    const eq = part.indexOf("=");
    const name = eq > 0 ? part.slice(0, eq).trim() : "";
    if (name) keepCookie(jar, { name, value: part.slice(eq + 1).trim(), path: "/", secure: false });
  }
  return jar;
}

export function docsSession(link: string, fetchImpl: McpFetch, auth: McpDocsAuth = NO_AUTH): McpDocsSession {
  return { start: new URL(link), fetchImpl, auth, jar: docsJar(auth) };
}

function defaultCookiePath(url: URL): string {
  const slash = url.pathname.lastIndexOf("/");
  return slash <= 0 ? "/" : url.pathname.slice(0, slash);
}

function cookiePathMatches(path: string, cookiePath: string): boolean {
  if (path === cookiePath) return true;
  if (!path.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || path[cookiePath.length] === "/";
}

function setCookieLines(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function rememberCookies(jar: McpDocsJar, headers: Headers, url: URL): void {
  const host = url.hostname.toLowerCase();
  for (const line of setCookieLines(headers)) {
    if (line.length > MAX_COOKIE_BYTES) continue;
    const [pair = "", ...attributes] = line.split(";");
    const eq = pair.indexOf("=");
    const name = eq > 0 ? pair.slice(0, eq).trim() : "";
    if (!name) continue;
    let path = defaultCookiePath(url);
    let secure = false;
    let maxAge: number | null = null;
    let expires: number | null = null;
    let foreign = false;
    for (const attribute of attributes) {
      const at = attribute.indexOf("=");
      const key = (at < 0 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
      const value = at < 0 ? "" : attribute.slice(at + 1).trim();
      if (key === "path" && value.startsWith("/")) path = value;
      else if (key === "secure") secure = true;
      else if (key === "max-age" && /^-?\d+$/.test(value)) maxAge = Number(value);
      else if (key === "expires" && Number.isFinite(Date.parse(value))) expires = Date.parse(value);
      else if (key === "domain") {
        const domain = value.replace(/^\./, "").toLowerCase();
        if (domain && host !== domain && !host.endsWith(`.${domain}`)) foreign = true;
      }
    }
    if (foreign) continue;
    const expired = maxAge !== null ? maxAge <= 0 : expires !== null && expires <= Date.now();
    if (expired) jar.delete(`${path}\n${name}`);
    else keepCookie(jar, { name, value: pair.slice(eq + 1).trim(), path, secure });
  }
}

function cookieHeader(jar: McpDocsJar, url: URL): string {
  return [...jar.values()]
    .filter((cookie) => cookiePathMatches(url.pathname, cookie.path) && (!cookie.secure || url.protocol === "https:"))
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
}

function authorizedRequest(target: URL, auth: McpDocsAuth, cookies: string): { url: string; headers: Record<string, string> } {
  const url = new URL(target);
  url.hash = "";
  const headers: Record<string, string> = {
    Accept: "application/json, application/yaml, text/yaml, text/markdown, text/plain;q=0.9, text/html;q=0.8, */*;q=0.5",
    "User-Agent": "llmhub-mcp-anything",
  };
  if (auth.type === "bearer") headers.Authorization = `Bearer ${auth.secret}`;
  if (auth.type === "basic") headers.Authorization = `Basic ${Buffer.from(`${auth.name}:${auth.secret}`, "utf8").toString("base64")}`;
  if (auth.type === "header" && !sendsCookieHeader(auth)) {
    for (const key of Object.keys(headers)) if (key.toLowerCase() === auth.name.toLowerCase()) delete headers[key];
    headers[auth.name] = auth.secret;
  }
  if (auth.type === "query") url.searchParams.set(auth.name, auth.secret);
  if (cookies) headers.Cookie = cookies;
  return { url: url.toString(), headers };
}

export function docsPageUrl(target: URL, auth: McpDocsAuth): URL {
  const url = new URL(target);
  url.hash = "";
  if (auth.type === "query" && auth.name) url.searchParams.delete(auth.name);
  return url;
}

export async function loadDocsPage(
  session: McpDocsSession,
  target: URL,
  limit = MAX_LINKED_DOCS_BYTES,
  follows: (url: URL) => boolean = () => true,
): Promise<McpDocsResponse> {
  const { start, auth, jar } = session;
  let current = new URL(target);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const trusted = sameSite(start, current);
    if (!trusted && auth.type === "query" && current.searchParams.get(auth.name) === auth.secret) current.searchParams.delete(auth.name);
    const request = trusted ? authorizedRequest(current, auth, cookieHeader(jar, current)) : authorizedRequest(current, NO_AUTH, "");
    const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const response = await session.fetchImpl(request.url, {
      method: "GET",
      headers: request.headers,
      signal: session.signal ? AbortSignal.any([timeout, session.signal]) : timeout,
    });
    if (trusted) rememberCookies(jar, response.headers, current);
    if (REDIRECTS.has(response.status)) {
      await cancelQuietly(response.body);
      const location = response.headers.get("location");
      if (!location || !URL.canParse(location, current)) throw new Error("MCP_BUILDER_FETCH");
      current = new URL(location, current);
      if (!follows(current)) throw new Error("MCP_BUILDER_FETCH_SKIPPED");
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      await cancelQuietly(response.body);
      throw new Error("MCP_BUILDER_FETCH_AUTH");
    }
    if (!response.ok) {
      await cancelQuietly(response.body);
      throw new Error("MCP_BUILDER_FETCH");
    }
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (Number.isFinite(declared) && declared > limit) {
      await cancelQuietly(response.body);
      throw new Error("MCP_BUILDER_FETCH_SIZE");
    }
    const bytes = await readUpTo(response, limit);
    return {
      url: docsPageUrl(current, auth),
      requested: docsPageUrl(target, auth),
      redirected: hop > 0,
      contentType: response.headers.get("content-type") ?? "",
      bytes,
    };
  }
  throw new Error("MCP_BUILDER_FETCH");
}

export async function fetchDocs(link: string, fetchImpl: McpFetch, auth: McpDocsAuth = NO_AUTH): Promise<McpLinkedDocument> {
  const session = docsSession(link, fetchImpl, auth);
  const page = await loadDocsPage(session, session.start);
  const url = new URL(page.url);
  url.search = "";
  return { url: url.toString(), contentType: page.contentType, bytes: page.bytes };
}

export function linkedText(doc: Pick<McpLinkedDocument, "contentType" | "bytes">): string {
  const text = Buffer.from(doc.bytes).toString("utf8");
  return isHtml(doc.contentType, text) ? htmlText(text) : text;
}

export const DOCS_FETCH_POLICY: McpDocsFetchPolicy = {
  hostConcurrency: 4,
  minIntervalMs: 100,
  timeoutMs: 30_000,
  retries: 4,
  retryBaseMs: 1_000,
  maxRetryWaitMs: 120_000,
};

const CRAWL_ACCEPT = "text/html, application/xhtml+xml, text/markdown, text/plain;q=0.9, application/json;q=0.9, application/yaml;q=0.8, */*;q=0.5";
const CRAWL_REDIRECTS = 5;
const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
const PAUSE_STATUS = new Set([429, 503]);
const NOT_FOUND_STATUS = new Set([404, 410]);
const CHARSET_SNIFF = 2048;

class HostGate {
  private active = 0;
  private nextAt = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private limit: number,
    private interval: number,
  ) {}

  pace(crawlDelayMs: number): void {
    this.interval = Math.max(this.interval, crawlDelayMs);
    this.limit = 1;
  }

  pause(until: number): void {
    this.nextAt = Math.max(this.nextAt, until);
  }

  async acquire(deps: McpDocsFetchDeps, signal: AbortSignal): Promise<void> {
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active += 1;
    const now = deps.now();
    const wait = this.nextAt - now;
    this.nextAt = Math.max(now, this.nextAt) + this.interval;
    if (wait > 0) await deps.sleep(wait, signal);
  }

  release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active = Math.max(0, this.active - 1);
  }
}

export function decompressed(bytes: Uint8Array, encoding: string, limit: number): Uint8Array {
  const kind = encoding.trim().toLowerCase();
  if (!kind || kind === "identity" || !bytes.byteLength) return bytes;
  try {
    if (kind === "gzip" || kind === "x-gzip") {
      return bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes, { maxOutputLength: limit }) : bytes;
    }
    if (kind === "br") return brotliDecompressSync(bytes, { maxOutputLength: limit });
    if (kind === "deflate") {
      try {
        return inflateSync(bytes, { maxOutputLength: limit });
      } catch (err) {
        if (err instanceof RangeError) throw err;
        return inflateRawSync(bytes, { maxOutputLength: limit });
      }
    }
  } catch (err) {
    if (err instanceof RangeError || (err instanceof Error && /maxOutputLength|buffer/i.test(err.message))) {
      throw new Error("MCP_BUILDER_FETCH_SIZE", { cause: err });
    }
    return bytes;
  }
  return bytes;
}

function charsetOf(contentType: string, bytes: Uint8Array): string {
  const declared = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)?.[1];
  if (declared) return declared.toLowerCase();
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  const head = Buffer.from(bytes.subarray(0, CHARSET_SNIFF)).toString("latin1");
  const meta = /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head)?.[1] ?? /<\?xml[^>]+encoding\s*=\s*["']([\w.:-]+)/i.exec(head)?.[1];
  return (meta ?? "utf-8").toLowerCase();
}

export function decodeBody(bytes: Uint8Array, contentType: string): string {
  const charset = charsetOf(contentType, bytes);
  try {
    return new TextDecoder(charset).decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    return new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
  }
}

function retryAfterMs(headers: Headers, now: number): number | null {
  const header = headers.get("retry-after")?.trim() ?? "";
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

function statusReason(status: number): McpDocsReason {
  if (status === 401 || status === 403) return "auth_required";
  if (NOT_FOUND_STATUS.has(status)) return "not_found";
  if (status === 429) return "rate_limited";
  if (status === 408) return "timeout";
  if (status >= 500) return "server_error";
  return "http_error";
}

function errorReason(err: unknown): McpDocsReason {
  const code = err instanceof Error ? err.message : "";
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : "";
  if (/^MCP_URL_/.test(code) || /^MCP_URL_/.test(cause)) return "blocked_address";
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) return "timeout";
  return "network";
}

export class DocsFetcher {
  readonly bytes = { wire: 0 };
  readonly requests = { sent: 0 };
  private readonly gates = new Map<string, HostGate>();

  constructor(
    readonly session: McpDocsSession,
    readonly policy: McpDocsFetchPolicy,
    readonly deps: McpDocsFetchDeps,
  ) {}

  private gate(url: URL): HostGate {
    let gate = this.gates.get(url.origin);
    if (!gate) {
      gate = new HostGate(this.policy.hostConcurrency, this.policy.minIntervalMs);
      this.gates.set(url.origin, gate);
    }
    return gate;
  }

  pace(origin: URL, crawlDelayMs: number): void {
    this.gate(origin).pace(crawlDelayMs);
  }

  private backoff(attempt: number): number {
    return Math.round(this.policy.retryBaseMs * 2 ** attempt * (0.5 + this.deps.random()));
  }

  private headers(target: URL, accept: string): { url: string; headers: Record<string, string> } {
    const { start, auth, jar } = this.session;
    const trusted = sameSite(start, target);
    const current = new URL(target);
    if (!trusted && auth.type === "query" && current.searchParams.get(auth.name) === auth.secret) current.searchParams.delete(auth.name);
    const request = trusted ? authorizedRequest(current, auth, cookieHeader(jar, current)) : authorizedRequest(current, NO_AUTH, "");
    request.headers.Accept = accept;
    request.headers["Accept-Encoding"] = "gzip, deflate, br";
    return request;
  }

  async fetch(target: URL, options: McpDocsFetchOptions): Promise<McpDocsFetchOutcome> {
    const signals = [this.session.signal, options.signal].filter((signal): signal is AbortSignal => Boolean(signal));
    const outer = signals.length ? AbortSignal.any(signals) : new AbortController().signal;
    const accept = options.accept ?? CRAWL_ACCEPT;
    let current = new URL(target);
    current.hash = "";
    let attempts = 0;
    let wireBytes = 0;
    const failure = (status: McpDocsFetchFailure["status"], reason: McpDocsReason, httpStatus = 0): McpDocsFetchFailure => ({
      ok: false,
      status,
      reason,
      httpStatus,
      attempts,
      wireBytes,
    });
    for (let hop = 0; hop <= CRAWL_REDIRECTS; hop += 1) {
      let redirect: URL;
      for (let attempt = 0; ; attempt += 1) {
        if (outer.aborted) return failure("skipped", "cancelled");
        const gate = this.gate(current);
        await gate.acquire(this.deps, outer);
        if (outer.aborted) {
          gate.release();
          return failure("skipped", "cancelled");
        }
        attempts += 1;
        this.requests.sent += 1;
        const request = this.headers(current, accept);
        let response: Response;
        try {
          response = await this.session.fetchImpl(request.url, {
            method: "GET",
            headers: request.headers,
            signal: AbortSignal.any([outer, AbortSignal.timeout(this.policy.timeoutMs)]),
          });
        } catch (err) {
          gate.release();
          if (outer.aborted) return failure("skipped", "cancelled");
          const reason = errorReason(err);
          if (reason === "blocked_address") return failure("skipped", reason);
          if (attempt + 1 >= this.policy.retries) return failure("failed", reason);
          await this.deps.sleep(this.backoff(attempt), outer);
          continue;
        }
        try {
          if (sameSite(this.session.start, current)) rememberCookies(this.session.jar, response.headers, current);
          const { status } = response;
          if (REDIRECTS.has(status)) {
            await cancelQuietly(response.body);
            const location = response.headers.get("location");
            if (!location || !URL.canParse(location, current)) return failure("failed", "http_error", status);
            redirect = new URL(location, current);
            redirect.hash = "";
            break;
          }
          if (RETRY_STATUS.has(status)) {
            await cancelQuietly(response.body);
            const hinted = retryAfterMs(response.headers, this.deps.now());
            const wait = hinted === null ? this.backoff(attempt) : hinted + Math.round(this.deps.random() * 250);
            if (attempt + 1 >= this.policy.retries || wait > this.policy.maxRetryWaitMs) return failure("failed", statusReason(status), status);
            if (PAUSE_STATUS.has(status)) gate.pause(this.deps.now() + wait);
            else await this.deps.sleep(wait, outer);
            continue;
          }
          if (!response.ok) {
            await cancelQuietly(response.body);
            return failure("failed", statusReason(status), status);
          }
          const declared = Number(response.headers.get("content-length") ?? 0);
          const encoding = response.headers.get("content-encoding") ?? "";
          if (!encoding && Number.isFinite(declared) && declared > options.maxBytes) {
            await cancelQuietly(response.body);
            return failure("skipped", "too_large", status);
          }
          let raw: Uint8Array;
          try {
            raw = await readUpTo(response, options.maxBytes);
          } catch (err) {
            if (err instanceof Error && err.message === "MCP_BUILDER_FETCH_SIZE") return failure("skipped", "too_large", status);
            if (outer.aborted) return failure("skipped", "cancelled");
            if (attempt + 1 >= this.policy.retries) return failure("failed", errorReason(err), status);
            continue;
          }
          wireBytes += raw.byteLength;
          this.bytes.wire += raw.byteLength;
          let bytes: Uint8Array;
          try {
            bytes = decompressed(raw, encoding, options.maxBytes);
          } catch {
            return failure("skipped", "too_large", status);
          }
          return {
            ok: true,
            url: docsPageUrl(current, this.session.auth),
            requested: docsPageUrl(target, this.session.auth),
            redirected: hop > 0,
            status,
            headers: response.headers,
            contentType: response.headers.get("content-type") ?? "",
            bytes,
            wireBytes,
            attempts,
          };
        } finally {
          gate.release();
        }
      }
      if (options.follows && !options.follows(redirect)) return failure("skipped", "redirect_out_of_scope");
      current = redirect;
    }
    return failure("failed", "http_error");
  }
}
