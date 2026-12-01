import "server-only";
import { CRAWL_USER_AGENT } from "@/lib/rag/crawl/fetch";
import { MAX_ROBOTS_BYTES, blockAllPolicy, emptyPolicy, parseRobots, robotsAllows } from "@/lib/rag/crawl/robots";
import { hostKey, normalizeUrl } from "@/lib/rag/crawl/urls";
import type { CrawlDeps, CrawlFetched, CrawlHostRobots } from "@/types/knowledge-crawl";

export const MAX_REDIRECTS = 5;
export const MAX_RETRIES = 3;
export const RETRY_BASE_MS = 2_000;
export const MAX_RETRY_WAIT_MS = 120_000;
export const HOST_CONCURRENCY = 2;
export const REQUEST_TIMEOUT_MS = 30_000;

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

export type CrawlLoad =
  | { outcome: "fetched"; response: CrawlFetched; requested: string }
  | { outcome: "robots"; url: string }
  | { outcome: "redirect_refused"; url: string };

export type SessionOptions = {
  respectRobots: boolean;
  maxRequests?: number;
  honorCrawlDelay?: boolean;
};

export type LoadOptions = {
  maxBytes: number;
  accept: string;
  conditional?: { etag: string; lastModified: string };
  follows?: (url: string) => boolean;
  checkRobots?: boolean;
};

class HostGate {
  private active = 0;
  private nextAt = 0;
  private readonly waiting: (() => void)[] = [];
  private limit = HOST_CONCURRENCY;

  constructor(private interval: number) {}

  pace(crawlDelayMs: number | null, minInterval: number): void {
    if (crawlDelayMs === null) return;
    this.interval = Math.max(minInterval, crawlDelayMs);
    this.limit = 1;
  }

  pause(until: number): void {
    this.nextAt = Math.max(this.nextAt, until);
  }

  async acquire(deps: CrawlDeps, signal: AbortSignal): Promise<void> {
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

export class CrawlSession {
  readonly bytes = { used: 0 };
  readonly requests = { sent: 0 };
  private readonly gates = new Map<string, HostGate>();
  private readonly robots = new Map<string, Promise<CrawlHostRobots>>();

  readonly respectRobots: boolean;
  private readonly maxRequests: number;
  private readonly honorCrawlDelay: boolean;

  constructor(
    readonly deps: CrawlDeps,
    readonly signal: AbortSignal,
    options: SessionOptions,
  ) {
    this.respectRobots = options.respectRobots;
    this.maxRequests = options.maxRequests ?? Number.POSITIVE_INFINITY;
    this.honorCrawlDelay = options.honorCrawlDelay ?? true;
  }

  private gate(url: string): HostGate {
    const key = hostKey(url);
    let gate = this.gates.get(key);
    if (!gate) {
      gate = new HostGate(this.deps.minIntervalMs);
      this.gates.set(key, gate);
    }
    return gate;
  }

  private retryWait(response: CrawlFetched, attempt: number): number {
    const header = response.headers.get("retry-after")?.trim() ?? "";
    const backoff = RETRY_BASE_MS * 2 ** attempt;
    if (/^\d+$/.test(header)) return Math.max(Number(header) * 1000, backoff);
    const at = Date.parse(header);
    if (Number.isFinite(at)) return Math.max(at - Date.now(), backoff);
    return backoff;
  }

  async request(url: string, headers: Record<string, string>, maxBytes: number): Promise<CrawlFetched> {
    const gate = this.gate(url);
    for (let attempt = 0; ; attempt += 1) {
      if (this.signal.aborted || this.requests.sent >= this.maxRequests) throw new Error("CRAWL_ABORTED");
      this.requests.sent += 1;
      await gate.acquire(this.deps, this.signal);
      let response: CrawlFetched;
      try {
        const signal = AbortSignal.any([this.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
        response = await this.deps.transport({ url, headers, signal, maxBytes });
      } catch (err) {
        const raw = err instanceof Error ? err.message : "";
        if (this.signal.aborted) throw new Error("CRAWL_ABORTED", { cause: err });
        const code = raw === "CRAWL_ABORTED" ? "CRAWL_FETCH_FAILED" : raw;
        if (code !== "CRAWL_FETCH_FAILED" || attempt >= MAX_RETRIES - 1) throw code === raw ? err : new Error(code, { cause: err });
        gate.pause(this.deps.now() + RETRY_BASE_MS * 2 ** attempt);
        continue;
      } finally {
        gate.release();
      }
      this.bytes.used += response.bytes.byteLength;
      if (!RETRY_STATUS.has(response.status) || attempt >= MAX_RETRIES - 1) return response;
      const wait = this.retryWait(response, attempt);
      if (wait > MAX_RETRY_WAIT_MS) return response;
      gate.pause(this.deps.now() + wait);
    }
  }

  async hostRobots(url: string): Promise<CrawlHostRobots> {
    if (!this.respectRobots) return { state: "ignored", policy: emptyPolicy() };
    return this.robotsOf(url);
  }

  robotsOf(url: string): Promise<CrawlHostRobots> {
    const key = hostKey(url);
    let pending = this.robots.get(key);
    if (!pending) {
      pending = this.fetchRobots(key);
      this.robots.set(key, pending);
    }
    return pending;
  }

  private async fetchRobots(origin: string): Promise<CrawlHostRobots> {
    let target = `${origin}/robots.txt`;
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const response = await this.request(target, this.headers("text/plain, */*;q=0.5"), MAX_ROBOTS_BYTES);
        if (REDIRECT_STATUS.has(response.status)) {
          const next = normalizeUrl(response.headers.get("location") ?? "", target);
          if (!next) break;
          target = next;
          continue;
        }
        if (response.status >= 200 && response.status < 300) {
          const policy = parseRobots(Buffer.from(response.bytes).toString("utf8"));
          if (this.honorCrawlDelay) this.gate(origin).pace(policy.crawlDelayMs, this.deps.minIntervalMs);
          return { state: "found", policy };
        }
        if (response.status >= 400 && response.status < 500 && response.status !== 429) return { state: "missing", policy: emptyPolicy() };
        return { state: "unreachable", policy: blockAllPolicy() };
      }
      return { state: "missing", policy: emptyPolicy() };
    } catch (err) {
      const code = err instanceof Error ? err.message : "";
      if (code === "CRAWL_TOO_LARGE") return { state: "missing", policy: emptyPolicy() };
      if (code === "CRAWL_ABORTED" || code === "CRAWL_URL_BLOCKED") throw err;
      return { state: "unreachable", policy: blockAllPolicy() };
    }
  }

  headers(accept: string, conditional?: LoadOptions["conditional"]): Record<string, string> {
    const headers: Record<string, string> = { Accept: accept, "User-Agent": CRAWL_USER_AGENT };
    if (conditional?.etag) headers["If-None-Match"] = conditional.etag;
    if (conditional?.lastModified) headers["If-Modified-Since"] = conditional.lastModified;
    return headers;
  }

  async allowed(url: string): Promise<boolean> {
    if (!this.respectRobots) return true;
    return robotsAllows((await this.robotsOf(url)).policy, url);
  }

  async load(url: string, options: LoadOptions): Promise<CrawlLoad> {
    let current = url;
    const headers = this.headers(options.accept, options.conditional);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (options.checkRobots !== false && !(await this.allowed(current))) return { outcome: "robots", url: current };
      const response = await this.request(current, headers, options.maxBytes);
      if (!REDIRECT_STATUS.has(response.status)) {
        return { outcome: "fetched", response: { ...response, url: current, redirected: hop > 0 }, requested: url };
      }
      const next = normalizeUrl(response.headers.get("location") ?? "", current);
      if (!next) throw new Error("CRAWL_FETCH_FAILED");
      if (options.follows && !options.follows(next)) return { outcome: "redirect_refused", url: next };
      current = next;
    }
    throw new Error("CRAWL_FETCH_FAILED");
  }
}
