import "server-only";
import { classifyContent, pageContent, robotsHeader } from "@/lib/rag/crawl/content";
import { checkCrawlUrl } from "@/lib/rag/crawl/fetch";
import { urlFilter } from "@/lib/rag/crawl/patterns";
import { robotsAllows } from "@/lib/rag/crawl/robots";
import { PAGE_BYTES, crawlableLink } from "@/lib/rag/crawl/runner";
import { CrawlSession } from "@/lib/rag/crawl/session";
import { collectSitemapUrls } from "@/lib/rag/crawl/sitemap-collect";
import { inHostScope, urlExtension } from "@/lib/rag/crawl/urls";
import type { CrawlDeps, CrawlPreview, CrawlPreviewInput } from "@/types/knowledge-crawl";

export const PREVIEW_TIME_MS = 8_000;
export const PREVIEW_REQUESTS = 12;
export const PREVIEW_SAMPLE = 8;
export const PREVIEW_SITEMAP_FILES = 3;

const PAGE_ACCEPT = "text/html, application/xhtml+xml, text/markdown, text/plain;q=0.9, */*;q=0.5";
const MAX_COUNTED = 50_000;

type Tally = Pick<CrawlPreview, "matched" | "excluded" | "matchedCount" | "excludedCount">;

function tally(): Tally {
  return { matched: [], excluded: [], matchedCount: 0, excludedCount: 0 };
}

function counter(input: CrawlPreviewInput, result: Tally): (url: string) => boolean {
  const filter = urlFilter(input.include, input.exclude);
  const seen = new Set<string>();
  return (url) => {
    if (seen.has(url) || !inHostScope(input.url, url, input.includeSubdomains) || !crawlableLink(url)) return true;
    seen.add(url);
    if (filter(url) === "included") {
      result.matchedCount += 1;
      if (result.matched.length < PREVIEW_SAMPLE) result.matched.push(url);
    } else {
      result.excludedCount += 1;
      if (result.excluded.length < PREVIEW_SAMPLE) result.excluded.push(url);
    }
    return seen.size < MAX_COUNTED;
  };
}

function failureCode(err: unknown): string {
  const code = err instanceof Error ? err.message : "";
  return code === "CRAWL_URL_BLOCKED" || code === "CRAWL_URL_INVALID" ? code : "CRAWL_UNREACHABLE";
}

export async function previewCrawl(input: CrawlPreviewInput, deps: CrawlDeps): Promise<CrawlPreview> {
  const verdict = checkCrawlUrl(input.url);
  if (!verdict.ok) throw new Error(verdict.code);
  const signal = AbortSignal.timeout(PREVIEW_TIME_MS);
  const session = new CrawlSession({ ...deps, minIntervalMs: 0 }, signal, {
    respectRobots: input.respectRobots,
    maxRequests: PREVIEW_REQUESTS,
    honorCrawlDelay: false,
  });
  const result: CrawlPreview = {
    url: input.url,
    host: verdict.url.hostname,
    title: "",
    robots: "ignored",
    startAllowed: true,
    sitemapUrl: null,
    contentKind: null,
    status: null,
    loginWall: false,
    noindex: false,
    ...tally(),
    estimatedPages: null,
    truncated: false,
  };
  try {
    const robots = await session.robotsOf(input.url);
    if (input.respectRobots) {
      result.robots = robots.state;
      result.startAllowed = robotsAllows(robots.policy, input.url);
    }
  } catch (err) {
    throw new Error(failureCode(err), { cause: err });
  }
  if (input.mode !== "sitemap") {
    try {
      const load = await session.load(input.url, { maxBytes: PAGE_BYTES, accept: PAGE_ACCEPT, checkRobots: false });
      if (load.outcome === "fetched") {
        const { response } = load;
        result.status = response.status;
        if (response.status >= 200 && response.status < 300) {
          const kind = classifyContent(response.headers.get("content-type") ?? "", urlExtension(response.url), response.bytes);
          result.contentKind = kind.kind;
          if (kind.kind === "html") {
            const page = pageContent(Buffer.from(response.bytes).toString("utf8"), {
              url: response.url,
              requested: input.url,
              redirected: response.redirected,
            });
            result.title = page.title;
            result.loginWall = page.loginWall;
            result.noindex = input.respectRobots && (page.noindex || robotsHeader(response.headers).noindex);
            if (input.mode === "site") {
              const count = counter(input, result);
              for (const link of page.links) count(link);
            }
          }
        }
      }
    } catch (err) {
      throw new Error(failureCode(err), { cause: err });
    }
  }
  if (input.mode === "single") return result;
  const sitemapTally = input.mode === "sitemap" ? result : tally();
  try {
    await collectSitemapUrls(session, input, {
      onUrl: counter(input, sitemapTally),
      onLocated: (url) => {
        result.sitemapUrl = url;
      },
      maxFiles: PREVIEW_SITEMAP_FILES,
    });
  } catch (err) {
    const code = err instanceof Error ? err.message : "";
    if (code === "CRAWL_URL_BLOCKED") throw err;
  }
  if (result.sitemapUrl) result.estimatedPages = sitemapTally.matchedCount;
  result.truncated = (result.estimatedPages ?? result.matchedCount) > input.maxUrls;
  return result;
}
