import "server-only";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip } from "node:zlib";
import { VERSION } from "@/lib/gateway/core";
import { McpError } from "@/lib/mcp/errors";
import { pinnedLookup, responseHeaders } from "@/lib/mcp/transport";
import { checkServerUrl } from "@/lib/mcp/url-guard";
import { MAX_MATCH_URL_LENGTH } from "@/lib/rag/crawl/patterns";
import type { CrawlDeps, CrawlTransport, CrawlUrlCode } from "@/types/knowledge-crawl";

export const CRAWL_USER_AGENT = `LLMHubBot/${VERSION} (compatible; LLM Hub knowledge base crawler; honors robots.txt)`;
export const DEFAULT_MIN_INTERVAL_MS = 500;

export function checkCrawlUrl(raw: string): { ok: true; url: URL } | { ok: false; code: CrawlUrlCode } {
  const text = raw.trim();
  if (!text || text.length > MAX_MATCH_URL_LENGTH || !URL.canParse(text)) return { ok: false, code: "CRAWL_URL_INVALID" };
  const url = new URL(text);
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, code: "CRAWL_URL_INVALID" };
  if (url.username || url.password) return { ok: false, code: "CRAWL_URL_INVALID" };
  const probe = new URL(url);
  probe.protocol = "https:";
  probe.hash = "";
  const verdict = checkServerUrl(probe.href, false);
  if (!verdict.ok) return { ok: false, code: verdict.code === "MCP_URL_BLOCKED" ? "CRAWL_URL_BLOCKED" : "CRAWL_URL_INVALID" };
  url.hash = "";
  return { ok: true, url };
}

function crawlError(err: unknown): Error {
  if (err instanceof McpError) return new Error(err.message === "MCP_URL_BLOCKED" ? "CRAWL_URL_BLOCKED" : "CRAWL_FETCH_FAILED");
  const cause = err instanceof Error ? err.cause : null;
  if (cause instanceof McpError) return crawlError(cause);
  if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) return new Error("CRAWL_ABORTED");
  if (err instanceof Error && /^CRAWL_[A-Z_]+$/.test(err.message)) return err;
  return new Error("CRAWL_FETCH_FAILED");
}

function decoded(res: Readable, encoding: string): Readable | null {
  if (!encoding || encoding === "identity") return res;
  if (encoding === "gzip" || encoding === "x-gzip") return res.pipe(createGunzip());
  if (encoding === "br") return res.pipe(createBrotliDecompress());
  return null;
}

export const crawlTransport: CrawlTransport = (request) =>
  new Promise((resolve, reject) => {
    const verdict = checkCrawlUrl(request.url);
    if (!verdict.ok) {
      reject(new Error(verdict.code));
      return;
    }
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(crawlError(err));
    };
    const send = verdict.url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send(
      verdict.url,
      {
        method: "GET",
        headers: { ...request.headers, "Accept-Encoding": "gzip, br" },
        signal: request.signal,
        lookup: pinnedLookup(false),
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const headers = responseHeaders(res);
        if (status < 200 || status >= 300) {
          res.resume();
          settled = true;
          resolve({ url: request.url, status, headers, bytes: new Uint8Array(), redirected: false });
          return;
        }
        const declared = Number(res.headers["content-length"] ?? 0);
        const encoding = String(res.headers["content-encoding"] ?? "")
          .trim()
          .toLowerCase();
        const body = decoded(res, encoding);
        if (!body || (!encoding && Number.isFinite(declared) && declared > request.maxBytes)) {
          req.destroy();
          fail(new Error(body ? "CRAWL_TOO_LARGE" : "CRAWL_UNSUPPORTED"));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        body.on("data", (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > request.maxBytes) {
            body.destroy();
            req.destroy();
            fail(new Error("CRAWL_TOO_LARGE"));
            return;
          }
          chunks.push(chunk);
        });
        body.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({ url: request.url, status, headers, bytes: Buffer.concat(chunks), redirected: false });
        });
        body.on("error", fail);
        res.on("error", fail);
      },
    );
    req.on("error", fail);
    req.end();
  });

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

export function defaultCrawlDeps(): CrawlDeps {
  return { transport: crawlTransport, now: Date.now, sleep: abortableSleep, minIntervalMs: DEFAULT_MIN_INTERVAL_MS };
}
