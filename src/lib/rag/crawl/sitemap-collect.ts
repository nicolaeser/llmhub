import "server-only";
import type { CrawlSession } from "@/lib/rag/crawl/session";
import { MAX_SITEMAP_BYTES, MAX_SITEMAP_DEPTH, MAX_SITEMAP_FILES, parseSitemap } from "@/lib/rag/crawl/sitemap";
import { hostKey, inHostScope, normalizeUrl } from "@/lib/rag/crawl/urls";
import type { CrawlConfig, SitemapEntries } from "@/types/knowledge-crawl";

const SITEMAP_ACCEPT = "application/xml, text/xml, application/x-gzip, text/plain;q=0.8, text/html;q=0.5, */*;q=0.3";
const MAX_ROBOTS_SITEMAPS = 5;
const FALLBACK_PATHS = ["/sitemap.xml", "/sitemap_index.xml"];

export type SitemapScope = Pick<CrawlConfig, "url" | "includeSubdomains">;

export type SitemapCollectOptions = {
  onUrl: (url: string) => boolean;
  onLocated?: (url: string) => void;
  maxFiles?: number;
  maxBytes?: number;
};

export type SitemapCollected = { sitemapUrl: string; complete: boolean; files: number };

type Fetched = { kind: "parsed"; entries: SitemapEntries } | { kind: "none" } | { kind: "failed" };

async function fetchSitemap(session: CrawlSession, url: string, scope: SitemapScope): Promise<Fetched> {
  try {
    const load = await session.load(url, {
      maxBytes: MAX_SITEMAP_BYTES,
      accept: SITEMAP_ACCEPT,
      checkRobots: false,
      follows: (next) => inHostScope(scope.url, next, true),
    });
    if (load.outcome !== "fetched") return { kind: "none" };
    const { status } = load.response;
    if (status >= 500 || status === 429) return { kind: "failed" };
    if (status < 200 || status >= 300) return { kind: "none" };
    const entries = parseSitemap(load.response.bytes);
    return entries ? { kind: "parsed", entries } : { kind: "none" };
  } catch (err) {
    const code = err instanceof Error ? err.message : "";
    if (code === "CRAWL_ABORTED" || code === "CRAWL_URL_BLOCKED") throw err;
    if (code === "CRAWL_SITEMAP_INVALID" || code === "CRAWL_TOO_LARGE" || code === "CRAWL_UNSUPPORTED") return { kind: "none" };
    return { kind: "failed" };
  }
}

export async function locateSitemap(session: CrawlSession, scope: SitemapScope): Promise<{ url: string; entries: SitemapEntries }> {
  const tried = new Set<string>();
  let failed = false;
  const attempt = async (url: string) => {
    if (tried.has(url)) return null;
    tried.add(url);
    const fetched = await fetchSitemap(session, url, scope);
    if (fetched.kind === "failed") failed = true;
    return fetched.kind === "parsed" ? { url, entries: fetched.entries } : null;
  };
  const direct = await attempt(scope.url);
  if (direct) return direct;
  const robots = await session.robotsOf(scope.url);
  const listed = robots.policy.sitemaps
    .map((value) => normalizeUrl(value))
    .filter((value): value is string => Boolean(value) && inHostScope(scope.url, value!, true))
    .slice(0, MAX_ROBOTS_SITEMAPS);
  const origin = hostKey(scope.url);
  for (const candidate of [...listed, ...FALLBACK_PATHS.map((path) => `${origin}${path}`)]) {
    const found = await attempt(candidate);
    if (found) return found;
  }
  throw new Error(failed ? "CRAWL_SITEMAP_FAILED" : "CRAWL_SITEMAP_NOT_FOUND");
}

export async function collectSitemapUrls(
  session: CrawlSession,
  scope: SitemapScope,
  options: SitemapCollectOptions,
): Promise<SitemapCollected> {
  const located = await locateSitemap(session, scope);
  options.onLocated?.(located.url);
  const maxFiles = options.maxFiles ?? MAX_SITEMAP_FILES;
  const queue: { url: string; depth: number; entries?: SitemapEntries }[] = [{ url: located.url, depth: 0, entries: located.entries }];
  const visited = new Set([located.url]);
  let complete = true;
  let files = 1;
  const maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY;
  while (queue.length) {
    if (session.bytes.used >= maxBytes) {
      complete = false;
      break;
    }
    const item = queue.shift()!;
    let entries = item.entries;
    if (!entries) {
      const fetched = await fetchSitemap(session, item.url, scope);
      if (fetched.kind !== "parsed") {
        complete = false;
        continue;
      }
      entries = fetched.entries;
    }
    if (entries.kind === "index") {
      for (const child of entries.urls) {
        const url = normalizeUrl(child);
        if (!url || visited.has(url) || !inHostScope(scope.url, url, true)) continue;
        if (item.depth + 1 >= MAX_SITEMAP_DEPTH || files >= maxFiles) {
          complete = false;
          continue;
        }
        visited.add(url);
        files += 1;
        queue.push({ url, depth: item.depth + 1 });
      }
      continue;
    }
    for (const raw of entries.urls) {
      const url = normalizeUrl(raw);
      if (url && !options.onUrl(url)) return { sitemapUrl: located.url, complete: false, files };
    }
  }
  return { sitemapUrl: located.url, complete, files };
}
