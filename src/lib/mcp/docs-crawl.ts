import { createHash } from "node:crypto";
import { apiDocumentText, type ApiDocumentText } from "@/lib/mcp/api-formats/document-text";
import { parseDocsHtml } from "@/lib/mcp/docs-content";
import {
  apiFormatUrl,
  LLMS_PROBES,
  SEARCH_INDEX_PROBES,
  SITEMAP_PROBES,
  SPEC_PROBES_FOLDER,
  SPEC_PROBES_ROOT,
  docsScript,
  embeddedJson,
  harvestEmbedded,
  libraryScript,
  llmsLinks,
  probeFolders,
  probeUrls,
  searchIndexUrls,
  specLike,
  specUrlsInText,
  specsIn,
  swaggerConfigUrls,
} from "@/lib/mcp/docs-discovery";
import { sameSite } from "@/lib/mcp/docs-login";
import {
  DOCS_FETCH_POLICY,
  DocsFetcher,
  decodeBody,
  decodeEntities,
  docsPageUrl,
  docsSession,
  htmlText,
  isHtml,
  loadDocsPage,
} from "@/lib/mcp/docs-source";
import { MAX_ROBOTS_BYTES, emptyPolicy, parseRobots, robotsAllows } from "@/lib/rag/crawl/robots";
import { MAX_SITEMAP_BYTES, parseSitemap } from "@/lib/rag/crawl/sitemap";
import { normalizeUrl } from "@/lib/rag/crawl/urls";
import { extractDocument } from "@/lib/rag/extract";
import { parseJsonOrNull } from "@/lib/utils/json";
import { MAX_CRAWL_DEPTH } from "@/schemas/mcp";
import type { RobotsPolicy } from "@/types/knowledge-crawl";
import type {
  McpCrawlBudget,
  McpCrawlLimit,
  McpDocsAuth,
  McpDocsCrawl,
  McpDocsFetched,
  McpDocsLink,
  McpDocsPage,
  McpDocsResponse,
  McpDocsSession,
  McpDocsSite,
  McpFetch,
} from "@/types/mcp";
import type {
  McpDocsCrawlLimits,
  McpDocsCrawlRun,
  McpDocsCrawlStats,
  McpDocsCrawlStore,
  McpDocsDiscoveryEvent,
  McpDocsFetchOk,
  McpDocsLimit,
  McpDocsPageKind,
  McpDocsPageStatus,
  McpDocsQueued,
  McpDocsReason,
  McpDocsRecord,
  McpDocsResume,
  McpDocsStoredLink,
  McpDocsVia,
} from "@/types/mcp-docs";

export const CRAWL_MAX_PAGES = 300;
export const CRAWL_PAGE_BYTES = 4_000_000;
export const CRAWL_TOTAL_BYTES = 40_000_000;
export const CRAWL_TIME_MS = 120_000;
export const CRAWL_CONCURRENCY = 4;
export const MAX_FETCHED_PAGES = 30;

const MAX_SEEN = 5_000;
const MAX_TITLE = 200;
const FETCH_PAGE_TIMEOUT_MS = 20_000;
const LOGIN_WALL_TEXT = 3_000;
const BOILERPLATE_MIN_PAGES = 3;
const BOILERPLATE_SHARE = 0.5;
const CONTENT_RUN = 3;
const MIN_SECRET_CHARS = 6;

const ASSET_EXTENSIONS = new Set([
  "css",
  "js",
  "mjs",
  "cjs",
  "map",
  "wasm",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "svg",
  "webp",
  "avif",
  "ico",
  "bmp",
  "tif",
  "tiff",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "zip",
  "gz",
  "tgz",
  "tar",
  "rar",
  "7z",
  "bz2",
  "xz",
  "jar",
  "war",
  "mp3",
  "mp4",
  "m4a",
  "webm",
  "ogg",
  "wav",
  "avi",
  "mov",
  "mkv",
  "flac",
  "exe",
  "dmg",
  "msi",
  "apk",
  "iso",
  "bin",
  "deb",
  "rpm",
  "pdf",
  "doc",
  "docx",
  "ppt",
  "pptx",
  "xls",
  "xlsx",
  "odt",
  "ods",
  "odp",
  "epub",
]);
const SESSION_PATH = /log[-_]?out|log[-_]?off|sign[-_]?out|sign[-_]?off|abmelden|ausloggen/i;
const DESTRUCTIVE_SEGMENT = /^(?:delete|remove|destroy)$/i;
const DOCUMENT_SEGMENT = /\.(?:html?|xhtml|md|markdown|txt|rst|adoc)$/i;
const DESTRUCTIVE_QUERY = /delete|remove|destroy|log[-_]?out|log[-_]?off|sign[-_]?out|sign[-_]?off|abmelden|ausloggen/i;
const HIDDEN_BLOCKS = /<!--[\s\S]*?-->|<(script|style|template|noscript)\b[\s\S]*?<\/\1\s*>/gi;
const LINK_TAG = /<(a|area|frame|iframe|link|base)\b([^>]*)>/gi;
const ATTRIBUTE = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const SPEC_HINT = /["'`]([^"'`\s<>(){}]{2,300})["'`]/g;
const SPEC_FILE = /(?:openapi|swagger|api[-_]?docs?)[^/]*\.(?:json|ya?ml)$/i;
const SPEC_PATH = /(?:^|\/)(?:openapi|swagger|api-docs)(?:\.(?:json|ya?ml))?$/i;
const PASSWORD_FIELD = /<input\b[^>]*\btype\s*=\s*["']?password\b/i;
const LOGIN_PATH = /(?:^|[/_.-])(?:log-?in|sign-?in|sign_in|anmelden|sso|saml|cas|auth|authorize|session|oauth2?)(?:$|[/_.-])/i;
const TEXT_TYPES = /^(?:text\/|application\/(?:json|ld\+json|ya?ml|x-yaml|xml|markdown|graphql|[\w.-]+\+(?:json|xml|yaml)))/i;
const CRAWL_SKIPPED_FORMATS = ["har"] as const;

type CrawlItem = { url: URL; depth: number; order: number; spec: boolean };

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("base64url");
}

function directoryOf(url: URL): string {
  return url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1) || "/";
}

function extensionOf(url: URL): string {
  const last = url.pathname.split("/").pop() ?? "";
  const dot = last.lastIndexOf(".");
  return dot > 0 ? last.slice(dot + 1).toLowerCase() : "";
}

export function crawlBudget(now = Date.now()): McpCrawlBudget {
  return { pages: CRAWL_MAX_PAGES, bytes: CRAWL_TOTAL_BYTES, fetches: MAX_FETCHED_PAGES, deadline: now + CRAWL_TIME_MS };
}

export function specUrl(url: URL): boolean {
  return SPEC_FILE.test(url.pathname) || SPEC_PATH.test(url.pathname) || apiFormatUrl(url);
}

export function skippedUrl(url: URL): "asset" | "session" | null {
  if (url.protocol !== "http:" && url.protocol !== "https:") return "asset";
  if (ASSET_EXTENSIONS.has(extensionOf(url))) return "asset";
  const path = decoded(url.pathname);
  if (SESSION_PATH.test(path)) return "session";
  const segments = path.split("/").filter(Boolean);
  const action = (segment: string) => !DOCUMENT_SEGMENT.test(segment) && DESTRUCTIVE_SEGMENT.test(segment.replace(/\.[A-Za-z0-9]+$/, ""));
  if (segments.some(action)) return "session";
  if (url.search && DESTRUCTIVE_QUERY.test(decoded(url.search))) return "session";
  return null;
}

export function inCrawlScope(site: Pick<McpDocsSite, "session" | "scopes">, url: URL): boolean {
  if (!sameSite(site.session.start, url)) return false;
  return site.scopes.some((scope) => url.pathname.startsWith(scope) || `${url.pathname}/` === scope);
}

function attributesOf(raw: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of raw.matchAll(ATTRIBUTE)) {
    const name = match[1]!.toLowerCase();
    if (!found.has(name)) found.set(name, decodeEntities(match[2] ?? match[3] ?? match[4] ?? "").trim());
  }
  return found;
}

function resolved(value: string, base: URL): URL | null {
  if (!value || /^(?:mailto|javascript|tel|data|sms|ftp|file):/i.test(value) || !URL.canParse(value, base)) return null;
  const url = new URL(value, base);
  return url.protocol === "http:" || url.protocol === "https:" ? url : null;
}

export function pageLinks(html: string, pageUrl: URL): { links: URL[]; specs: URL[] } {
  const visible = html.replace(HIDDEN_BLOCKS, " ");
  const tags = [...visible.matchAll(LINK_TAG)].map((match) => ({ tag: match[1]!.toLowerCase(), attributes: attributesOf(match[2] ?? "") }));
  const baseHref = tags.find((entry) => entry.tag === "base" && entry.attributes.get("href"))?.attributes.get("href") ?? "";
  const base = resolved(baseHref, pageUrl) ?? pageUrl;
  const links: URL[] = [];
  for (const { tag, attributes } of tags) {
    if (tag === "base") continue;
    if (tag === "link") {
      const rel = (attributes.get("rel") ?? "").toLowerCase().split(/\s+/);
      if (!rel.includes("next") && !rel.includes("alternate")) continue;
    }
    const url = resolved(attributes.get(tag === "frame" || tag === "iframe" ? "src" : "href") ?? "", base);
    if (url) links.push(url);
  }
  const specs: URL[] = [];
  for (const match of html.matchAll(SPEC_HINT)) {
    const url = resolved(decodeEntities(match[1]!), base);
    if (url && specUrl(url)) specs.push(url);
  }
  for (const match of html.matchAll(/\bspec-url\s*=\s*["']([^"']+)["']/gi)) {
    const url = resolved(decodeEntities(match[1]!), base);
    if (url) specs.push(url);
  }
  return { links, specs };
}

export function htmlTitle(html: string): string {
  const raw = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html)?.[1] ?? /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(html)?.[1] ?? "";
  return htmlText(raw).replace(/\s+/g, " ").slice(0, MAX_TITLE).trim();
}

export function loginWall(html: string, text: string, response: Pick<McpDocsResponse, "url" | "requested" | "redirected">): boolean {
  const toLogin = response.redirected && LOGIN_PATH.test(response.url.pathname) && !LOGIN_PATH.test(response.requested.pathname);
  const short = text.length < LOGIN_WALL_TEXT;
  if (PASSWORD_FIELD.test(html)) return short || toLogin;
  return toLogin && short;
}

function contentRun(lines: string[], common: (line: string) => boolean, order: number[], length: number): number {
  let run = 0;
  let first = -1;
  let unique = -1;
  for (const at of order) {
    const line = lines[at]!.trim();
    if (!line) continue;
    if (common(line)) {
      run = 0;
      continue;
    }
    if (unique < 0) unique = at;
    if (run === 0) first = at;
    run += 1;
    if (run === length) return first;
  }
  return unique;
}

export function withoutBoilerplate(pages: McpDocsPage[]): McpDocsPage[] {
  if (pages.length < BOILERPLATE_MIN_PAGES) return pages;
  const lines = pages.map((page) => page.text.split("\n"));
  const counts = new Map<string, number>();
  for (const list of lines) {
    for (const line of new Set(list.map((entry) => entry.trim()).filter(Boolean))) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const threshold = Math.max(BOILERPLATE_MIN_PAGES, Math.ceil(pages.length * BOILERPLATE_SHARE));
  const common = (line: string) => (counts.get(line) ?? 0) >= threshold;
  const kept = new Set<string>();
  return pages.map((page, index) => {
    const list = lines[index]!;
    const forward = list.map((_, at) => at);
    const start = contentRun(list, common, forward, CONTENT_RUN);
    const end = contentRun(list, common, [...forward].reverse(), 1);
    const body = start >= 0 && end >= start;
    const text = list
      .filter((line, at) => {
        const key = line.trim();
        if (!key || !common(key) || (body && at >= start && at <= end)) return true;
        if (kept.has(key)) return false;
        kept.add(key);
        return true;
      })
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return { ...page, text };
  });
}

function secretsOf(auth: McpDocsAuth): string[] {
  const cookies = auth.type === "cookie" || (auth.type === "header" && auth.name.toLowerCase() === "cookie");
  const values = [auth.secret, ...(cookies ? auth.secret.split(";").map((part) => part.slice(part.indexOf("=") + 1)) : [])];
  return [...new Set(values.map((value) => value.trim()).filter((value) => value.length >= MIN_SECRET_CHARS))].sort(
    (a, b) => b.length - a.length,
  );
}

export function withoutSecrets(text: string, auth: McpDocsAuth): string {
  return secretsOf(auth).reduce((current, secret) => current.split(secret).join("[credential]"), text);
}

function docsPage(site: McpDocsSite, url: URL, title: string, text: string): McpDocsPage {
  const { auth } = site.session;
  return { url: url.href, title: withoutSecrets(title, auth), text: withoutSecrets(text, auth) };
}

function textual(contentType: string, text: string): boolean {
  if (contentType) return TEXT_TYPES.test(contentType);
  return !text.includes("\u0000");
}

function limitHit(site: McpDocsSite, limit: McpCrawlLimit): true {
  site.stats.truncated ??= limit;
  return true;
}

function remember(site: McpDocsSite, text: string): boolean {
  const key = digest(text);
  if (site.texts.has(key)) return false;
  site.texts.add(key);
  return true;
}

function emptySite(link: McpDocsLink, index: number, fetchImpl: McpFetch, budget: McpCrawlBudget): McpDocsSite {
  const session = docsSession(link.url, fetchImpl, { type: link.auth, name: link.name, secret: link.secret });
  return {
    link: index,
    session,
    scopes: [directoryOf(session.start)],
    pages: [],
    specs: [],
    stats: { pages: 0, skipped: 0, failed: 0, truncated: null },
    budget,
    seen: new Set([docsPageUrl(session.start, session.auth).href]),
    texts: new Set(),
  };
}

function follows(site: McpDocsSite): (url: URL) => boolean {
  return (url) => !sameSite(site.session.start, url) || skippedUrl(url) !== "session";
}

async function visit(
  site: McpDocsSite,
  session: McpDocsSession,
  item: CrawlItem,
  found: Map<number, McpDocsPage>,
  queue: CrawlItem[],
  next: () => number,
) {
  const { budget } = site;
  budget.pages -= 1;
  const limit = Math.min(CRAWL_PAGE_BYTES, Math.max(0, budget.bytes));
  let response: McpDocsResponse;
  try {
    response = await loadDocsPage(session, item.url, limit, follows(site));
  } catch (err) {
    const code = err instanceof Error ? err.message : "";
    if (session.signal?.aborted) limitHit(site, "time");
    else if (code === "MCP_BUILDER_FETCH_SIZE" && limit < CRAWL_PAGE_BYTES) limitHit(site, "bytes");
    else if (code === "MCP_BUILDER_FETCH") site.stats.failed += 1;
    else if (code.startsWith("MCP_")) site.stats.skipped += 1;
    else site.stats.failed += 1;
    return;
  }
  budget.bytes -= response.bytes.byteLength;
  const final = response.url;
  if (final.href !== item.url.href) {
    if (site.seen.has(final.href)) return;
    site.seen.add(final.href);
  }
  if (!sameSite(site.session.start, final) || (!item.spec && !inCrawlScope(site, final))) {
    site.stats.skipped += 1;
    return;
  }
  const raw = Buffer.from(response.bytes).toString("utf8");
  if (!isHtml(response.contentType, raw)) {
    const spec = apiDocumentText(raw, final.href, CRAWL_SKIPPED_FORMATS);
    if (spec) {
      site.specs.push({ url: final.href, text: withoutSecrets(spec.text, site.session.auth) });
      return;
    }
    if (!textual(response.contentType, raw)) {
      site.stats.skipped += 1;
      return;
    }
    if (raw.trim() && remember(site, raw)) found.set(item.order, docsPage(site, final, "", raw.trim()));
    return;
  }
  const text = htmlText(raw);
  if (loginWall(raw, text, response)) {
    site.stats.skipped += 1;
    return;
  }
  enqueue(site, raw, final, item.depth, queue, next);
  if (text && remember(site, text)) found.set(item.order, docsPage(site, final, htmlTitle(raw), text));
}

function enqueue(site: McpDocsSite, html: string, pageUrl: URL, depth: number, queue: CrawlItem[], next: () => number) {
  const { links, specs } = pageLinks(html, pageUrl);
  const add = (raw: URL, spec: boolean) => {
    const url = docsPageUrl(raw, site.session.auth);
    if (!sameSite(site.session.start, url) || site.seen.has(url.href)) return;
    if (!spec && !inCrawlScope(site, url)) return;
    const skip = skippedUrl(url);
    if (skip === "asset") return;
    if (site.seen.size >= MAX_SEEN) {
      limitHit(site, "pages");
      return;
    }
    site.seen.add(url.href);
    if (skip === "session") {
      site.stats.skipped += 1;
      return;
    }
    if (!spec && depth + 1 > MAX_CRAWL_DEPTH) {
      limitHit(site, "depth");
      return;
    }
    const item = { url, depth: depth + 1, order: next(), spec };
    if (spec) queue.unshift(item);
    else queue.push(item);
  };
  for (const url of specs) add(url, true);
  for (const url of links) add(url, specUrl(url) && !inCrawlScope(site, url));
}

function halted(site: McpDocsSite): boolean {
  const { budget } = site;
  if (site.specs.length) return true;
  if (Date.now() >= budget.deadline) return limitHit(site, "time");
  if (budget.pages <= 0) return limitHit(site, "pages");
  if (budget.bytes <= 0) return limitHit(site, "bytes");
  return false;
}

async function crawlFrom(site: McpDocsSite, html: string, from: URL): Promise<void> {
  const queue: CrawlItem[] = [];
  const found = new Map<number, McpDocsPage>();
  let order = 0;
  const next = () => (order += 1);
  const session: McpDocsSession = { ...site.session, signal: AbortSignal.timeout(Math.max(1, site.budget.deadline - Date.now())) };
  enqueue(site, html, from, 0, queue, next);
  const running = new Set<Promise<void>>();
  for (;;) {
    while (queue.length && running.size < CRAWL_CONCURRENCY && !halted(site)) {
      const item = queue.shift()!;
      const task: Promise<void> = visit(site, session, item, found, queue, next).finally(() => running.delete(task));
      running.add(task);
    }
    if (!running.size) break;
    await Promise.race(running);
  }
  site.pages.push(...[...found.entries()].sort(([a], [b]) => a - b).map(([, page]) => page));
}

export async function crawlDocs(link: McpDocsLink, index: number, fetchImpl: McpFetch, budget: McpCrawlBudget): Promise<McpDocsCrawl> {
  const site = emptySite(link, index, fetchImpl, budget);
  const first = await loadDocsPage(site.session, site.session.start);
  budget.pages -= 1;
  budget.bytes -= first.bytes.byteLength;
  const raw = Buffer.from(first.bytes).toString("utf8");
  if (!isHtml(first.contentType, raw)) return { first, site: null };
  const text = htmlText(raw);
  if (loginWall(raw, text, first)) throw new Error("MCP_BUILDER_FETCH_AUTH");
  site.seen.add(first.url.href);
  if (sameSite(site.session.start, first.url) && !site.scopes.includes(directoryOf(first.url))) site.scopes.push(directoryOf(first.url));
  remember(site, text);
  if (text) site.pages.push(docsPage(site, first.url, htmlTitle(raw), text));
  if (link.crawl) await crawlFrom(site, raw, first.url);
  site.pages = withoutBoilerplate(site.pages);
  site.stats.pages = site.pages.length;
  return { first, site };
}

function fetchProblem(code: string): string {
  if (code === "MCP_BUILDER_FETCH_AUTH") return "The site rejected the sign-in of the documentation link for this page.";
  if (code === "MCP_BUILDER_FETCH_SIZE") return "The page is too large.";
  if (code === "MCP_BUILDER_FETCH_SKIPPED") return "The page redirects to an address the crawler does not open.";
  if (code.startsWith("MCP_URL_")) return "This address is not allowed.";
  return "The page could not be loaded.";
}

export async function fetchSitePage(site: McpDocsSite, raw: string): Promise<McpDocsFetched> {
  if (!URL.canParse(raw)) return { error: "Give a full http or https address." };
  const url = docsPageUrl(new URL(raw), site.session.auth);
  if (!sameSite(site.session.start, url)) return { error: "Only pages on the site of a documentation link can be fetched." };
  const known = site.pages.find((page) => page.url === url.href);
  if (known) return { page: known };
  if (skippedUrl(url)) return { error: "This address looks like a file, a sign-out, or a destructive action and is not opened." };
  if (site.budget.fetches <= 0) return { error: "The fetch limit for this draft is reached. Answer with what you have." };
  site.budget.fetches -= 1;
  let response: McpDocsResponse;
  try {
    response = await loadDocsPage({ ...site.session, signal: AbortSignal.timeout(FETCH_PAGE_TIMEOUT_MS) }, url, CRAWL_PAGE_BYTES, follows(site));
  } catch (err) {
    return { error: fetchProblem(err instanceof Error ? err.message : "") };
  }
  if (!sameSite(site.session.start, response.url)) return { error: "The page redirects to another site." };
  const text = Buffer.from(response.bytes).toString("utf8");
  let page: McpDocsPage;
  if (isHtml(response.contentType, text)) {
    const body = htmlText(text);
    if (loginWall(text, body, response)) return { error: "The page shows a sign-in form instead of documentation." };
    page = docsPage(site, response.url, htmlTitle(text), body);
  } else if (textual(response.contentType, text)) {
    page = docsPage(site, response.url, "", text.trim());
  } else {
    return { error: "The page is not text." };
  }
  site.seen.add(page.url);
  site.pages.push(page);
  site.stats.pages = site.pages.length;
  return { page };
}

export const DOCS_CRAWL_LIMITS: McpDocsCrawlLimits = { pages: 5_000, bytes: 500_000_000, timeMs: 30 * 60_000, depth: 12 };
export const DOCS_CRAWL_CAPS: McpDocsCrawlLimits = { pages: 20_000, bytes: 2_000_000_000, timeMs: 2 * 60 * 60_000, depth: 30 };
export const DOCS_PAGE_BYTES = 10_000_000;
export const DOCS_LARGE_BYTES = 40_000_000;
export const DOCS_CONCURRENCY = 8;
export const DOCS_MAX_ROWS = 60_000;

const ROWS_PER_PAGE_LIMIT = 4;
const MAX_SCRIPTS = 60;
const MAX_SCRIPTS_PER_PAGE = 20;
const MAX_SITEMAP_FILES = 50;
const MAX_SITEMAP_DEPTH = 3;
const MAX_DISCOVERY_EVENTS = 100;
const PROGRESS_MS = 1_500;
const FLUSH_ROWS = 200;
const EMBEDDED_TEXT = 80;
const BOILERPLATE_SAMPLE = 300;
const DOCUMENT_EXTENSIONS = new Set(["pdf", "docx", "pptx", "xlsx", "epub", "odt"]);
const DOCUMENT_TYPES = /^(?:application\/pdf|application\/epub\+zip|application\/vnd\.openxmlformats-officedocument\.)/i;
const SCRIPT_EXTENSIONS = new Set(["js", "mjs", "cjs"]);
const SPEC_ACCEPT = "application/json, application/yaml, application/x-yaml, text/yaml, text/plain;q=0.8, */*;q=0.5";
const SITEMAP_ACCEPT = "application/xml, text/xml, application/x-gzip, text/plain;q=0.8, */*;q=0.3";

type DocsRole = McpDocsQueued["role"];

type DocsSite = {
  index: number;
  link: McpDocsStoredLink;
  start: URL;
  scopes: string[];
  fetcher: DocsFetcher;
  robots: RobotsPolicy | null;
  startError: string;
};

export type DocsCrawlOutcome = {
  stats: McpDocsCrawlStats;
  indexed: number;
  startErrors: string[];
  stopped: "cancelled" | null;
};

export function docsCrawlLimits(raw: Partial<McpDocsCrawlLimits> = {}): McpDocsCrawlLimits {
  const pick = (key: keyof McpDocsCrawlLimits) => {
    const value = raw[key];
    const chosen = typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : DOCS_CRAWL_LIMITS[key];
    return Math.min(chosen, DOCS_CRAWL_CAPS[key]);
  };
  return { pages: pick("pages"), bytes: pick("bytes"), timeMs: pick("timeMs"), depth: pick("depth") };
}

export function emptyDocsStats(): McpDocsCrawlStats {
  return {
    found: 0,
    queued: 0,
    indexed: 0,
    skipped: 0,
    failed: 0,
    specs: 0,
    bytes: 0,
    fetches: 0,
    elapsedMs: 0,
    outOfScope: 0,
    unrecorded: 0,
    jsOnly: 0,
    loginWalls: 0,
    reasons: {},
    truncated: null,
    discovered: false,
    discovery: [],
  };
}

export function docsUrlKey(raw: URL, auth: McpDocsAuth): URL | null {
  const cleaned = normalizeUrl(docsPageUrl(raw, auth).href);
  if (!cleaned) return null;
  const url = new URL(cleaned);
  if (url.search) {
    const params = [...url.searchParams.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    url.search = new URLSearchParams(params).toString();
  }
  return url;
}

function roleOfUrl(url: URL, kind: McpDocsPageKind): DocsRole {
  if (kind === "file") return "file";
  if (kind === "spec") return SCRIPT_EXTENSIONS.has(extensionOf(url)) ? "script" : "spec";
  return "page";
}

function kindOfRole(role: DocsRole): McpDocsPageKind {
  if (role === "file") return "file";
  return role === "page" ? "page" : "spec";
}

function siblingHost(start: URL, target: URL): boolean {
  if (sameSite(start, target)) return true;
  const parent = (host: string) => host.split(".").slice(-2).join(".");
  return target.protocol === "https:" && start.hostname.split(".").length >= 2 && parent(start.hostname) === parent(target.hostname);
}

function plainText(markdown: string): string {
  return markdown
    .replace(/\{#[^}]*\}/g, "")
    .replace(/[#`|*>-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function firstHeading(text: string): string {
  return (/^\s*#{1,6}\s+(.+?)(?:\s+\{#[^}]*\})?\s*$/m.exec(text.slice(0, 4000))?.[1] ?? "").slice(0, MAX_TITLE).trim();
}

function mediaOf(contentType: string): string {
  return contentType.split(";")[0]!.trim().toLowerCase();
}

function startErrorOf(reason: McpDocsReason): string {
  if (reason === "auth_required" || reason === "login_wall") return "MCP_BUILDER_FETCH_AUTH";
  if (reason === "blocked_address") return "MCP_URL_BLOCKED";
  if (reason === "too_large") return "MCP_BUILDER_FETCH_SIZE";
  return "MCP_BUILDER_FETCH";
}

function boilerplateCandidates(samples: string[]): Set<string> {
  const counts = new Map<string, number>();
  for (const text of samples) {
    const lines = new Set<string>();
    let fenced = false;
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (line.startsWith("```")) fenced = !fenced;
      if (fenced || !line || line.startsWith("#") || line.startsWith("|") || line.length > 300) continue;
      lines.add(line);
    }
    for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const threshold = Math.max(BOILERPLATE_MIN_PAGES, Math.ceil(samples.length * BOILERPLATE_SHARE));
  return new Set([...counts].filter(([, count]) => count >= threshold).map(([line]) => line));
}

export function stripBoilerplate(text: string, common: Set<string>): string {
  if (!common.size) return text;
  const lines = text.split("\n");
  const fenced: boolean[] = [];
  let inside = false;
  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      fenced.push(true);
      inside = !inside;
    } else fenced.push(inside);
  }
  const isCommon = (line: string) => common.has(line.trim());
  const order = lines.map((_, at) => at).filter((at) => !fenced[at]);
  const start = contentRun(lines, isCommon, order, CONTENT_RUN);
  const end = contentRun(lines, isCommon, [...order].reverse(), 1);
  const body = start >= 0 && end >= start;
  return lines
    .filter((line, at) => fenced[at] || !isCommon(line) || (body && at >= start && at <= end))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

class DocsCrawler {
  private readonly sites: DocsSite[];
  private readonly limits: McpDocsCrawlLimits;
  private readonly known = new Map<string, McpDocsPageStatus>();
  private readonly hashes = new Map<string, string>();
  private readonly priority: McpDocsQueued[] = [];
  private readonly pages: McpDocsQueued[] = [];
  private pendingQueue: McpDocsQueued[] = [];
  private pendingRecords: McpDocsRecord[] = [];
  private stats = emptyDocsStats();
  private stop: McpDocsLimit | "cancelled" | null = null;
  private scripts = 0;
  private pageFetches = 0;
  private lastProgress = 0;
  private startedAt = 0;
  private deadline = 0;
  private readonly controller = new AbortController();
  private readonly signal: AbortSignal;
  private flushing: Promise<void> = Promise.resolve();

  constructor(private readonly run: McpDocsCrawlRun) {
    this.limits = docsCrawlLimits(run.config.limits);
    this.signal = AbortSignal.any([run.signal, this.controller.signal]);
    const policy = { ...DOCS_FETCH_POLICY };
    const fetchDeps = { now: run.deps.now, sleep: run.deps.sleep, random: run.deps.random };
    this.sites = run.config.links.flatMap((link, index) => {
      if (!URL.canParse(link.url)) return [];
      const session = docsSession(link.url, run.deps.fetchFor(link), { type: link.auth, name: link.name, secret: link.secret });
      session.signal = this.signal;
      const start = session.start;
      return [
        {
          index,
          link,
          start,
          scopes: run.config.scope === "site" ? ["/"] : [directoryOf(start)],
          fetcher: new DocsFetcher(session, policy, fetchDeps),
          robots: null,
          startError: "",
        },
      ];
    });
  }

  private site(index: number): DocsSite {
    return this.sites.find((site) => site.index === index) ?? this.sites[0]!;
  }

  private inScope(site: DocsSite, url: URL): boolean {
    if (!sameSite(site.start, url)) return false;
    return site.scopes.some((scope) => url.pathname.startsWith(scope) || `${url.pathname}/` === scope);
  }

  private siteFor(url: URL, role: DocsRole, preferred: DocsSite): DocsSite | null {
    const ordered = [preferred, ...this.sites.filter((site) => site !== preferred)];
    if (role === "page" || role === "file") return ordered.find((site) => this.inScope(site, url)) ?? null;
    if (role === "script") return ordered.find((site) => sameSite(site.start, url)) ?? null;
    return ordered.find((site) => sameSite(site.start, url)) ?? ordered.find((site) => siblingHost(site.start, url)) ?? null;
  }

  private count(status: McpDocsPageStatus, delta: number): void {
    if (status === "queued") this.stats.queued += delta;
    else this.stats[status] += delta;
  }

  private settle(record: McpDocsRecord): void {
    const previous = this.known.get(record.url);
    if (previous) this.count(previous, -1);
    else this.stats.found += 1;
    this.known.set(record.url, record.status);
    this.count(record.status, 1);
    if (record.reason) this.stats.reasons[record.reason] = (this.stats.reasons[record.reason] ?? 0) + 1;
    if (record.status === "indexed" && record.kind === "spec") this.stats.specs += 1;
    if (record.status === "indexed" && record.contentHash) this.hashes.set(record.contentHash, record.url);
    this.pendingRecords.push(record);
  }

  private record(
    item: Pick<McpDocsQueued, "url" | "depth">,
    kind: McpDocsPageKind,
    status: McpDocsRecord["status"],
    reason: McpDocsReason,
    extra: Partial<McpDocsRecord> = {},
  ): void {
    this.settle({
      url: item.url,
      title: "",
      status,
      reason,
      kind,
      text: "",
      bytes: 0,
      contentHash: "",
      depth: item.depth,
      attempts: 0,
      fetchedAt: null,
      ...extra,
    });
  }

  private limitHit(limit: McpDocsLimit): void {
    this.stats.truncated ??= limit;
  }

  private stopFor(item: McpDocsQueued): McpDocsReason | null {
    if (this.stop === "cancelled") return "cancelled";
    if (this.stop === "time") return "time_limit";
    if (this.stop === "bytes") return "byte_limit";
    if ((item.role === "page" || item.role === "file") && this.pageFetches >= this.limits.pages) {
      this.limitHit("pages");
      return "page_limit";
    }
    return null;
  }

  enqueue(raw: URL, role: DocsRole, via: McpDocsVia, depth: number, from: DocsSite): void {
    const fileLike = DOCUMENT_EXTENSIONS.has(extensionOf(raw));
    const chosenRole: DocsRole = role === "page" && fileLike ? "file" : role === "page" && specUrl(raw) ? "spec" : role;
    const url = docsUrlKey(raw, from.fetcher.session.auth);
    if (!url) return;
    const site = this.siteFor(url, chosenRole, from);
    if (!site) {
      this.stats.outOfScope += 1;
      return;
    }
    if (this.known.has(url.href)) return;
    const skip = skippedUrl(url);
    if (skip === "asset" && chosenRole !== "file" && chosenRole !== "script") return;
    if (this.known.size >= this.maxRows()) {
      this.stats.unrecorded += 1;
      this.limitHit("pages");
      return;
    }
    const item: McpDocsQueued = { url: url.href, depth, via, kind: kindOfRole(chosenRole), role: chosenRole, site: site.index };
    if (skip === "session") {
      this.record(item, item.kind, "skipped", "session_url");
      return;
    }
    if (chosenRole === "page" && depth > this.limits.depth) {
      this.limitHit("depth");
      this.record(item, item.kind, "skipped", "depth_limit");
      return;
    }
    if (chosenRole === "script" && this.scripts >= MAX_SCRIPTS) return;
    if (chosenRole === "script") this.scripts += 1;
    this.known.set(item.url, "queued");
    this.stats.found += 1;
    this.stats.queued += 1;
    this.pendingQueue.push(item);
    if (chosenRole === "page" || chosenRole === "file") this.pages.push(item);
    else this.priority.push(item);
  }

  private maxRows(): number {
    return Math.min(DOCS_MAX_ROWS, Math.max(this.limits.pages * ROWS_PER_PAGE_LIMIT, 1_000));
  }

  private event(event: McpDocsDiscoveryEvent): void {
    if (this.stats.discovery.length < MAX_DISCOVERY_EVENTS) this.stats.discovery.push(event);
  }

  private async allowed(site: DocsSite, url: URL): Promise<boolean> {
    if (!this.run.config.respectRobots || !site.robots || url.pathname === "/robots.txt") return true;
    return robotsAllows(site.robots, url.href);
  }

  private async loadRobots(site: DocsSite): Promise<void> {
    const url = new URL("/robots.txt", site.start);
    const fetched = await site.fetcher.fetch(url, {
      maxBytes: MAX_ROBOTS_BYTES,
      accept: "text/plain, */*;q=0.5",
      follows: (next) => sameSite(site.start, next),
    });
    if (!fetched.ok) {
      site.robots = emptyPolicy();
      this.event({ url: url.href, source: "robots", outcome: fetched.reason === "not_found" ? "none" : "failed", urls: 0 });
      return;
    }
    site.robots = parseRobots(decodeBody(fetched.bytes, fetched.contentType));
    if (this.run.config.respectRobots && site.robots.crawlDelayMs) site.fetcher.pace(site.start, site.robots.crawlDelayMs);
    this.event({ url: url.href, source: "robots", outcome: "found", urls: site.robots.sitemaps.length });
  }

  private async probe(site: DocsSite, url: URL, accept: string, maxBytes = DOCS_LARGE_BYTES): Promise<McpDocsFetchOk | null> {
    if (this.stop) return null;
    if (!(await this.allowed(site, url))) return null;
    const fetched = await site.fetcher.fetch(url, { maxBytes, accept, follows: (next) => sameSite(site.start, next) });
    this.stats.bytes += fetched.wireBytes;
    return fetched.ok ? fetched : null;
  }

  private async discoverSitemaps(site: DocsSite): Promise<void> {
    const listed = (site.robots?.sitemaps ?? [])
      .map((value) => (URL.canParse(value) ? new URL(value) : null))
      .filter((url): url is URL => url !== null && sameSite(site.start, url));
    const candidates = [...listed, ...probeUrls(site.start, SITEMAP_PROBES, [directoryOf(site.start), "/"])];
    const visited = new Set<string>();
    const queue = candidates.map((url) => ({ url, depth: 0 }));
    let files = 0;
    while (queue.length && files < MAX_SITEMAP_FILES && !this.stop) {
      const { url, depth } = queue.shift()!;
      if (visited.has(url.href)) continue;
      visited.add(url.href);
      const fetched = await this.probe(site, url, SITEMAP_ACCEPT, MAX_SITEMAP_BYTES);
      if (!fetched) continue;
      let entries;
      try {
        entries = parseSitemap(fetched.bytes);
      } catch {
        entries = null;
      }
      if (!entries) continue;
      files += 1;
      this.event({ url: url.href, source: "sitemap", outcome: "found", urls: entries.urls.length });
      for (const value of entries.urls) {
        if (!URL.canParse(value)) continue;
        const child = new URL(value);
        if (entries.kind === "index") {
          if (sameSite(site.start, child) && depth + 1 < MAX_SITEMAP_DEPTH) queue.push({ url: child, depth: depth + 1 });
        } else this.enqueue(child, "page", "sitemap", 1, site);
      }
      await this.maybeFlush();
    }
    if (!files) this.event({ url: site.start.origin, source: "sitemap", outcome: "none", urls: 0 });
  }

  private async discoverLlms(site: DocsSite): Promise<void> {
    let found = 0;
    for (const url of probeUrls(site.start, LLMS_PROBES, [directoryOf(site.start), "/"])) {
      const key = docsUrlKey(url, site.fetcher.session.auth);
      if (!key || this.known.has(key.href)) continue;
      const fetched = await this.probe(site, url, "text/markdown, text/plain;q=0.9, */*;q=0.3");
      if (!fetched || isHtml(fetched.contentType, decodeBody(fetched.bytes.subarray(0, 512), fetched.contentType))) continue;
      const text = decodeBody(fetched.bytes, fetched.contentType).trim();
      if (!text) continue;
      found += 1;
      const links = llmsLinks(text, fetched.url);
      this.event({ url: url.href, source: "llms", outcome: "found", urls: links.length });
      this.indexText(site, { url: key.href, depth: 1 }, fetched, text, firstHeading(text) || url.pathname.split("/").pop()!);
      for (const link of links) this.enqueue(link, "page", "llms", 1, site);
    }
    if (!found) this.event({ url: site.start.origin, source: "llms", outcome: "none", urls: 0 });
  }

  private async discoverSpecs(site: DocsSite): Promise<void> {
    const folders = probeFolders(site.start, 2).filter((folder) => folder !== "/");
    const urls = [...probeUrls(site.start, SPEC_PROBES_ROOT, ["/"]), ...probeUrls(site.start, SPEC_PROBES_FOLDER, folders)];
    let found = 0;
    for (const url of urls) {
      const key = docsUrlKey(url, site.fetcher.session.auth);
      if (!key || this.known.has(key.href)) continue;
      const fetched = await this.probe(site, url, SPEC_ACCEPT);
      if (!fetched) continue;
      const text = decodeBody(fetched.bytes, fetched.contentType);
      if (isHtml(fetched.contentType, text.slice(0, 512))) continue;
      const spec = apiDocumentText(text, fetched.url.href, CRAWL_SKIPPED_FORMATS);
      if (spec) {
        found += 1;
        this.event({ url: url.href, source: "spec_probe", outcome: "found", urls: 1 });
        this.indexSpec(site, { url: key.href, depth: 0 }, fetched, spec, false);
        continue;
      }
      const config = swaggerConfigUrls(parseJsonOrNull(text), fetched.url);
      if (config.length) {
        found += 1;
        this.event({ url: url.href, source: "spec_probe", outcome: "found", urls: config.length });
        for (const spec of config) this.enqueue(spec, "spec", "spec_probe", 0, site);
      }
    }
    if (!found) this.event({ url: site.start.origin, source: "spec_probe", outcome: "none", urls: urls.length });
  }

  private async discoverSearchIndexes(site: DocsSite): Promise<void> {
    let found = 0;
    for (const url of probeUrls(site.start, SEARCH_INDEX_PROBES, probeFolders(site.start))) {
      const fetched = await this.probe(site, url, "application/json, application/javascript, */*;q=0.5");
      if (!fetched) continue;
      const text = decodeBody(fetched.bytes, fetched.contentType);
      if (isHtml(fetched.contentType, text.slice(0, 512))) continue;
      const urls = searchIndexUrls(text, fetched.url);
      if (!urls.length) continue;
      found += 1;
      this.event({ url: url.href, source: "search_index", outcome: "found", urls: urls.length });
      for (const page of urls) this.enqueue(page, "page", "search_index", 1, site);
      await this.maybeFlush();
    }
    if (!found) this.event({ url: site.start.origin, source: "search_index", outcome: "none", urls: 0 });
  }

  private async discover(): Promise<void> {
    for (const site of this.sites) {
      if (this.stop) return;
      await this.loadRobots(site);
      if (!site.link.crawl) continue;
      await this.discoverSitemaps(site);
      await this.discoverLlms(site);
      await this.discoverSpecs(site);
      await this.discoverSearchIndexes(site);
    }
    this.stats.discovered = true;
  }

  private indexText(
    site: DocsSite,
    item: Pick<McpDocsQueued, "url" | "depth">,
    fetched: McpDocsFetchOk,
    text: string,
    title: string,
    kind: McpDocsPageKind = "page",
    reason: McpDocsReason = "",
  ): void {
    const { auth } = site.fetcher.session;
    const clean = withoutSecrets(text, auth);
    const hash = digest(clean);
    const base = {
      bytes: fetched.bytes.byteLength,
      attempts: fetched.attempts,
      fetchedAt: new Date(this.run.deps.now()),
      title: withoutSecrets(title, auth),
    };
    if (this.hashes.has(hash) && this.hashes.get(hash) !== item.url) {
      this.record(item, kind, "skipped", "duplicate", base);
      return;
    }
    this.record(item, kind, "indexed", reason, { ...base, text: clean, contentHash: hash });
  }

  private indexSpec(
    site: DocsSite,
    item: Pick<McpDocsQueued, "url" | "depth">,
    fetched: McpDocsFetchOk,
    spec: ApiDocumentText,
    converted: boolean,
  ): void {
    const info = typeof spec.document.info === "object" && spec.document.info ? (spec.document.info as Record<string, unknown>) : {};
    const title = typeof info.title === "string" ? info.title : (fetched.url.pathname.split("/").pop() ?? "");
    this.indexText(site, item, fetched, spec.text, title, "spec", converted || spec.converted ? "converted_spec" : "");
  }

  private embeddedSpecs(site: DocsSite, item: McpDocsQueued, fetched: McpDocsFetchOk, values: unknown[], label: string): number {
    let count = 0;
    for (const value of values) {
      for (const spec of specsIn(value, label)) {
        const text = JSON.stringify(spec.document, null, 1);
        if (this.hashes.has(digest(withoutSecrets(text, site.fetcher.session.auth)))) {
          if (count === 0 && item.role === "script") this.record(item, "spec", "skipped", "duplicate", { attempts: fetched.attempts });
          count += 1;
          continue;
        }
        const url = count === 0 && item.role === "script" ? item.url : `${item.url}#spec-${count + 1}`;
        if (url !== item.url) {
          if (this.known.has(url)) continue;
          this.stats.found += 1;
          this.known.set(url, "queued");
          this.count("queued", 1);
        }
        this.indexSpec(
          site,
          { url, depth: item.depth },
          fetched,
          { document: spec.document, text, format: "openapi", converted: false },
          spec.converted,
        );
        count += 1;
      }
    }
    return count;
  }

  private async handleScript(site: DocsSite, item: McpDocsQueued, fetched: McpDocsFetchOk): Promise<void> {
    const text = decodeBody(fetched.bytes, fetched.contentType);
    for (const spec of specUrlsInText(text, fetched.url)) this.enqueue(spec, "spec", "spec_link", item.depth, site);
    const values = embeddedJson(text);
    const label = fetched.url.pathname.split("/").pop() ?? "API";
    if (!this.embeddedSpecs(site, item, fetched, values, label)) {
      this.record(item, "spec", "skipped", "script_without_docs", {
        bytes: fetched.bytes.byteLength,
        attempts: fetched.attempts,
        fetchedAt: new Date(this.run.deps.now()),
      });
    }
  }

  private async handleDocument(site: DocsSite, item: McpDocsQueued, fetched: McpDocsFetchOk): Promise<void> {
    const meta = { bytes: fetched.bytes.byteLength, attempts: fetched.attempts, fetchedAt: new Date(this.run.deps.now()) };
    const name = fetched.url.pathname.split("/").pop() || "document";
    const extraction = extractDocument({ filename: name, contentType: fetched.contentType, payload: fetched.bytes });
    if (extraction.kind === "text" && extraction.text.trim()) {
      this.indexText(site, item, fetched, extraction.text.trim(), firstHeading(extraction.text) || name, "file");
      return;
    }
    if (extraction.kind === "ocr" && this.run.deps.documentText) {
      try {
        const text = await this.run.deps.documentText({ url: item.url, contentType: fetched.contentType, bytes: fetched.bytes });
        if (text?.trim()) {
          this.indexText(site, item, fetched, text.trim(), firstHeading(text) || name, "file");
          return;
        }
      } catch {
        this.record(item, "file", "failed", "extract_failed", meta);
        return;
      }
    }
    this.record(item, "file", "skipped", extraction.kind === "ocr" ? "needs_ocr" : "extract_failed", meta);
  }

  private async handleHtml(site: DocsSite, item: McpDocsQueued, fetched: McpDocsFetchOk, html: string): Promise<void> {
    const final = fetched.url;
    const parsed = parseDocsHtml(html, final);
    const meta = {
      bytes: fetched.bytes.byteLength,
      attempts: fetched.attempts,
      fetchedAt: new Date(this.run.deps.now()),
      title: withoutSecrets(parsed.title, site.fetcher.session.auth),
    };
    const text = plainText(parsed.markdown);
    if (loginWall(html, text, fetched)) {
      this.stats.loginWalls += 1;
      if (item.via === "start") site.startError ||= "MCP_BUILDER_FETCH_AUTH";
      this.record(item, "page", "skipped", "login_wall", meta);
      return;
    }
    const follow = site.link.crawl;
    const inlineText = parsed.embedded.join("\n");
    for (const spec of [...parsed.specs, ...specUrlsInText(inlineText, final)]) this.enqueue(spec, "spec", "spec_link", item.depth, site);
    if (follow) {
      for (const next of parsed.next) this.enqueue(next, "page", "next", item.depth, site);
      for (const link of parsed.nav) this.enqueue(link, "page", "nav", item.depth + 1, site);
      for (const link of parsed.links) {
        if (specLike(link)) this.enqueue(link, "spec", "spec_link", item.depth, site);
        else this.enqueue(link, "page", "link", item.depth + 1, site);
      }
    }
    const scripts = parsed.scripts.filter((script) => (parsed.jsShell ? !libraryScript(script) : docsScript(script)));
    for (const script of scripts.slice(0, MAX_SCRIPTS_PER_PAGE)) this.enqueue(script, "script", "script", item.depth, site);
    const values = parsed.embedded.flatMap((body) => embeddedJson(body));
    this.embeddedSpecs(site, item, fetched, values, parsed.title || final.pathname);
    if (parsed.canonical && parsed.canonical.href !== final.href && sameSite(site.start, parsed.canonical)) {
      const canonical = docsUrlKey(parsed.canonical, site.fetcher.session.auth);
      if (canonical && this.known.get(canonical.href) === "indexed") {
        this.record(item, "page", "skipped", "duplicate_canonical", meta);
        return;
      }
      if (canonical && follow) this.enqueue(canonical, "page", "canonical", item.depth, site);
    }
    let markdown = parsed.markdown;
    let reason: McpDocsReason = "";
    if (parsed.jsShell) {
      const harvest = harvestEmbedded(values, final);
      if (follow) for (const link of harvest.links) this.enqueue(link, "page", "embedded", item.depth + 1, site);
      if (harvest.text.length >= EMBEDDED_TEXT) {
        markdown = `${parsed.title ? `# ${parsed.title}\n\n` : ""}${markdown ? `${markdown}\n\n` : ""}${harvest.text}`;
        reason = "embedded_data";
      } else {
        this.stats.jsOnly += 1;
        this.record(item, "page", "skipped", "js_only", meta);
        return;
      }
    }
    if (!plainText(markdown)) {
      this.record(item, "page", "skipped", "empty", meta);
      return;
    }
    this.indexText(site, item, fetched, markdown, parsed.title, "page", reason);
  }

  private async handleFetched(site: DocsSite, item: McpDocsQueued, fetched: McpDocsFetchOk): Promise<void> {
    const media = mediaOf(fetched.contentType);
    const extension = extensionOf(fetched.url);
    if (DOCUMENT_TYPES.test(media) || (DOCUMENT_EXTENSIONS.has(extension) && /octet-stream|download|^$/.test(media))) {
      await this.handleDocument(site, item, fetched);
      return;
    }
    if (item.role === "script" || /javascript|ecmascript/.test(media)) {
      await this.handleScript(site, item, fetched);
      return;
    }
    const body = decodeBody(fetched.bytes, fetched.contentType);
    if (body.includes("\u0000") || (!TEXT_TYPES.test(media) && media && !/html|xml/.test(media))) {
      this.record(item, item.kind, "skipped", "not_text", {
        bytes: fetched.bytes.byteLength,
        attempts: fetched.attempts,
        fetchedAt: new Date(this.run.deps.now()),
      });
      return;
    }
    if (isHtml(fetched.contentType, body.slice(0, 1024))) {
      await this.handleHtml(site, item, fetched, body);
      return;
    }
    const spec = apiDocumentText(body.trim(), fetched.url.href, CRAWL_SKIPPED_FORMATS);
    if (spec) {
      this.indexSpec(site, item, fetched, spec, false);
      return;
    }
    const json = /json/.test(media) || /^\s*[[{]/.test(body) ? parseJsonOrNull(body) : null;
    if (json !== null && json !== undefined) {
      const configured = swaggerConfigUrls(json, fetched.url);
      const indexed = searchIndexUrls(body, fetched.url);
      if (this.embeddedSpecs(site, item, fetched, [json], fetched.url.pathname.split("/").pop() ?? "API")) return;
      for (const spec of configured) this.enqueue(spec, "spec", "spec_link", item.depth, site);
      if (site.link.crawl) for (const page of indexed) this.enqueue(page, "page", "search_index", item.depth + 1, site);
      const meta = { bytes: fetched.bytes.byteLength, attempts: fetched.attempts, fetchedAt: new Date(this.run.deps.now()) };
      this.record(item, item.kind, "skipped", configured.length || indexed.length ? "index_file" : "not_text", meta);
      return;
    }
    const text = body.trim();
    if (!text) {
      this.record(item, item.kind, "skipped", "empty", { bytes: fetched.bytes.byteLength, attempts: fetched.attempts });
      return;
    }
    if (/(?:^|\/)llms(?:-full)?\.txt$/.test(fetched.url.pathname) && site.link.crawl) {
      for (const link of llmsLinks(text, fetched.url)) this.enqueue(link, "page", "llms", item.depth + 1, site);
    }
    this.indexText(site, item, fetched, text, firstHeading(text), item.kind === "file" ? "file" : "page");
  }

  private async visit(item: McpDocsQueued): Promise<void> {
    const site = this.site(item.site);
    const url = new URL(item.url);
    if (!(await this.allowed(site, url))) {
      this.record(item, item.kind, "skipped", "robots");
      return;
    }
    const remaining = Math.max(0, this.limits.bytes - this.stats.bytes);
    const cap = item.role === "page" ? DOCS_PAGE_BYTES : DOCS_LARGE_BYTES;
    const maxBytes = Math.min(cap, remaining);
    const fetched = await site.fetcher.fetch(url, {
      maxBytes,
      accept: item.role === "spec" ? SPEC_ACCEPT : undefined,
      follows: (next) => sameSite(site.start, next) && skippedUrl(next) !== "session",
    });
    this.stats.bytes += fetched.wireBytes;
    this.stats.fetches += 1;
    if (this.stats.bytes >= this.limits.bytes && !this.stop) {
      this.stop = "bytes";
      this.limitHit("bytes");
    }
    if (!fetched.ok) {
      let reason = fetched.reason;
      if (reason === "cancelled") reason = this.stop === "time" || this.run.deps.now() >= this.deadline ? "time_limit" : "cancelled";
      if (reason === "too_large" && maxBytes < cap) reason = "byte_limit";
      const status = reason === "time_limit" || reason === "cancelled" || reason === "byte_limit" ? "skipped" : fetched.status;
      if (item.via === "start") site.startError ||= startErrorOf(reason);
      this.record(item, item.kind, status, reason, { attempts: fetched.attempts });
      return;
    }
    const final = docsUrlKey(fetched.url, site.fetcher.session.auth) ?? fetched.url;
    if (final.href !== item.url) {
      if (item.via === "start" && sameSite(site.start, final) && !site.scopes.includes(directoryOf(final)) && this.run.config.scope !== "site") {
        site.scopes.push(directoryOf(final));
      }
      const status = this.known.get(final.href);
      if (status && status !== "queued") {
        this.record(item, item.kind, "skipped", "duplicate_redirect", { attempts: fetched.attempts });
        return;
      }
      if ((item.role === "page" || item.role === "file") && !this.inScope(site, final)) {
        this.record(item, item.kind, "skipped", "redirect_out_of_scope", { attempts: fetched.attempts });
        return;
      }
    }
    await this.handleFetched(site, item, { ...fetched, url: final });
  }

  private async flush(): Promise<void> {
    const queue = this.pendingQueue;
    const records = this.pendingRecords;
    this.pendingQueue = [];
    this.pendingRecords = [];
    if (queue.length) await this.run.store.enqueue(queue);
    if (records.length) await this.run.store.settle(records);
  }

  private async progress(force = false): Promise<void> {
    const now = this.run.deps.now();
    if (!force && now - this.lastProgress < PROGRESS_MS) return;
    this.lastProgress = now;
    await this.flush();
    this.stats.elapsedMs = this.elapsedBefore + (now - this.startedAt);
    const keep = await this.run.store.progress(this.stats);
    if (!keep && !this.stop) {
      this.stop = "cancelled";
      this.controller.abort();
    }
  }

  private elapsedBefore = 0;

  private async maybeFlush(): Promise<void> {
    if (this.pendingQueue.length + this.pendingRecords.length >= FLUSH_ROWS) {
      this.flushing = this.flushing.then(() => this.flush());
      await this.flushing;
    }
    this.flushing = this.flushing.then(() => this.progress());
    await this.flushing;
  }

  private next(): McpDocsQueued | null {
    for (;;) {
      const item = this.priority.shift() ?? this.pages.shift();
      if (!item) return null;
      if (this.known.get(item.url) !== "queued") continue;
      const blocked = this.stopFor(item);
      if (blocked) {
        this.record(item, item.kind, "skipped", blocked);
        continue;
      }
      if (item.role === "page" || item.role === "file") this.pageFetches += 1;
      return item;
    }
  }

  private async resume(): Promise<void> {
    const resumed = await this.run.store.resume();
    for (const [url, status] of resumed.known) {
      if (!/^https?:/.test(url)) continue;
      this.known.set(url, status);
    }
    for (const [hash, url] of resumed.hashes) this.hashes.set(hash, url);
    if (resumed.stats) {
      this.stats = { ...emptyDocsStats(), ...resumed.stats, truncated: null };
      this.elapsedBefore = resumed.stats.elapsedMs;
    }
    this.stats.found = 0;
    this.stats.queued = 0;
    this.stats.indexed = 0;
    this.stats.skipped = 0;
    this.stats.failed = 0;
    for (const status of this.known.values()) {
      this.stats.found += 1;
      this.count(status, 1);
    }
    for (const item of resumed.queued) {
      const url = new URL(item.url);
      const role = roleOfUrl(url, item.kind);
      if (role === "script") this.scripts += 1;
      const site = this.sites.find((entry) => sameSite(entry.start, url)) ?? this.sites[0];
      const queued = { ...item, role, site: site?.index ?? 0 };
      if (role === "page" || role === "file") this.pages.push(queued);
      else this.priority.push(queued);
    }
    this.pageFetches = [...this.known.values()].filter((status) => status === "indexed" || status === "failed").length;
  }

  private async removeBoilerplate(): Promise<void> {
    const samples: string[] = [];
    for await (const batch of this.run.store.indexedTexts()) {
      for (const page of batch) if (samples.length < BOILERPLATE_SAMPLE) samples.push(page.text);
      if (samples.length >= BOILERPLATE_SAMPLE) break;
    }
    if (samples.length < BOILERPLATE_MIN_PAGES) return;
    const common = boilerplateCandidates(samples);
    if (!common.size) return;
    for await (const batch of this.run.store.indexedTexts()) {
      for (const page of batch) {
        const text = stripBoilerplate(page.text, common);
        if (text !== page.text && text) await this.run.store.rewrite(page.url, text);
      }
    }
  }

  async crawl(): Promise<DocsCrawlOutcome> {
    await this.resume();
    this.startedAt = this.run.deps.now();
    const budget = Math.max(0, this.limits.timeMs - this.elapsedBefore);
    this.deadline = this.startedAt + budget;
    const timer = setTimeout(() => {
      if (!this.stop) this.stop = "time";
      this.limitHit("time");
      this.controller.abort();
    }, budget);
    const beat = setInterval(() => {
      this.flushing = this.flushing.then(() => this.progress()).catch(() => undefined);
    }, PROGRESS_MS);
    try {
      if (!this.stats.discovered) {
        for (const site of this.sites) {
          this.enqueue(site.start, "page", "start", 0, site);
        }
      } else {
        for (const site of this.sites) if (!site.robots) await this.loadRobots(site);
      }
      const running = new Set<Promise<void>>();
      const track = (task: Promise<void>) => {
        const tracked: Promise<void> = task.catch(() => undefined).finally(() => running.delete(tracked));
        running.add(tracked);
      };
      if (!this.stats.discovered) track(this.discover());
      for (;;) {
        if (this.signal.aborted && !this.stop) this.stop = this.run.signal.aborted ? "cancelled" : "time";
        while (running.size < DOCS_CONCURRENCY + 1) {
          const item = this.next();
          if (!item) break;
          track(this.visit(item).catch(() => this.record(item, item.kind, "failed", "network")));
        }
        if (!running.size) break;
        await Promise.race(running);
        await this.maybeFlush();
      }
      if (this.run.signal.aborted) this.stop = "cancelled";
      await this.flush();
      if (this.stop !== "cancelled") await this.removeBoilerplate();
      await this.progress(true);
    } finally {
      clearTimeout(timer);
      clearInterval(beat);
      await this.flushing;
    }
    return {
      stats: this.stats,
      indexed: this.stats.indexed,
      startErrors: this.sites.map((site) => site.startError).filter(Boolean),
      stopped: this.stop === "cancelled" ? "cancelled" : null,
    };
  }
}

export function runDocsCrawl(run: McpDocsCrawlRun): Promise<DocsCrawlOutcome> {
  return new DocsCrawler(run).crawl();
}

export function memoryDocsStore(): McpDocsCrawlStore & {
  rows: Map<string, McpDocsRecord | (McpDocsQueued & { status: "queued" })>;
  stats: McpDocsCrawlStats | null;
} {
  const rows = new Map<string, McpDocsRecord | (McpDocsQueued & { status: "queued" })>();
  const store = {
    rows,
    stats: null as McpDocsCrawlStats | null,
    async resume(): Promise<McpDocsResume> {
      const known = new Map<string, McpDocsPageStatus>();
      const queued: McpDocsQueued[] = [];
      const hashes = new Map<string, string>();
      for (const [url, row] of rows) {
        known.set(url, row.status);
        if (row.status === "queued") queued.push(row as McpDocsQueued);
        else if (row.status === "indexed" && "contentHash" in row && row.contentHash) hashes.set(row.contentHash, url);
      }
      return { known, queued, hashes, stats: store.stats };
    },
    async enqueue(items: McpDocsQueued[]) {
      for (const item of items) if (!rows.has(item.url)) rows.set(item.url, { ...item, status: "queued" });
    },
    async settle(records: McpDocsRecord[]) {
      for (const record of records) rows.set(record.url, record);
    },
    async progress(stats: McpDocsCrawlStats) {
      store.stats = structuredClone(stats);
      return true;
    },
    async *indexedTexts() {
      const pages = [...rows.values()].filter(
        (row): row is McpDocsRecord => row.status === "indexed" && "text" in row && row.kind === "page" && /^https?:/.test(row.url),
      );
      yield pages.map((page) => ({ url: page.url, text: page.text }));
    },
    async rewrite(url: string, text: string) {
      const row = rows.get(url);
      if (row && "text" in row) rows.set(url, { ...row, text });
    },
  };
  return store;
}
