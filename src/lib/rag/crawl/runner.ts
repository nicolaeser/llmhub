import "server-only";

import { createHash } from "node:crypto";
import { skippedUrl } from "@/lib/mcp/docs-crawl";
import {
  DOCUMENT_EXTENSIONS,
  classifyContent,
  pageContent,
  pageDocument,
  robotsHeader,
  textTitle,
} from "@/lib/rag/crawl/content";
import {
  configKey,
  decodeProgress,
  encodeProgress,
  finishedCursor,
  urlHash,
  type CrawlProgress,
  type QueueItem,
} from "@/lib/rag/crawl/cursor";
import { defaultCrawlDeps } from "@/lib/rag/crawl/fetch";
import { urlFilter } from "@/lib/rag/crawl/patterns";
import { CrawlSession } from "@/lib/rag/crawl/session";
import { collectSitemapUrls } from "@/lib/rag/crawl/sitemap-collect";
import { documentFilename, inHostScope, urlExtension } from "@/lib/rag/crawl/urls";
import { crawlConfigSchema } from "@/schemas/knowledge-crawl";
import type { CrawlConfig, CrawlDeps, CrawlUrlVerdict } from "@/types/knowledge-crawl";
import type { SourceRunContext, SourceRunResult, SourceRunner, SourceStats } from "@/types/knowledge";

export const RUN_BUDGET_MS = 15 * 60_000;
export const RUN_BYTES = 512_000_000;
export const PAGE_BYTES = 5_000_000;
export const DOCUMENT_BYTES = 25_000_000;
export const CRAWL_CONCURRENCY = 2;
export const HEARTBEAT_MS = 20_000;

const PAGE_ACCEPT = "text/html, application/xhtml+xml, text/markdown, text/plain;q=0.9, application/pdf;q=0.8, */*;q=0.5";
const GONE = new Set([404, 410]);
const KEEP_STATUS = new Set([401, 403, 408, 425, 429]);

type KnownDocs = Awaited<ReturnType<SourceRunContext["known"]>>;

type StopReason = "time" | "bytes" | "aborted" | "lease" | "fatal";

type Fatal = { error: Error };

function emptyStats(): SourceStats {
  return { discovered: 0, added: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, failed: 0 };
}

function contentHash(payload: Uint8Array): string {
  return createHash("sha256").update(payload).digest("hex");
}

export function crawlConfigOf(raw: unknown): CrawlConfig {
  const parsed = crawlConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error("CRAWL_CONFIG_INVALID");
  return parsed.data;
}

export function crawlableLink(url: string): boolean {
  if (DOCUMENT_EXTENSIONS.has(urlExtension(url))) return skippedUrl(new URL(url)) !== "session";
  return skippedUrl(new URL(url)) === null;
}

export function encodeRemoteVersion(headers: Headers): string {
  const etag = headers.get("etag")?.trim().slice(0, 256) ?? "";
  const modified = headers.get("last-modified")?.trim().slice(0, 64) ?? "";
  return etag || modified ? `${etag}\n${modified}` : "";
}

export function decodeRemoteVersion(value: string): { etag: string; lastModified: string } | undefined {
  if (!value.includes("\n")) return undefined;
  const [etag = "", lastModified = ""] = value.split("\n");
  return etag || lastModified ? { etag, lastModified } : undefined;
}

class CrawlRun {
  readonly session: CrawlSession;
  readonly filter: (url: string) => CrawlUrlVerdict;
  readonly hashOwners = new Map<string, string>();
  readonly startedAt: number;
  private lastBeat: number;
  stop: StopReason | null = null;
  fatal: Fatal | null = null;
  startBlocked = false;

  constructor(
    readonly ctx: SourceRunContext,
    readonly deps: CrawlDeps,
    readonly config: CrawlConfig,
    readonly known: KnownDocs,
    readonly progress: CrawlProgress,
  ) {
    this.session = new CrawlSession(deps, ctx.signal, { respectRobots: config.respectRobots });
    this.filter = urlFilter(config.include, config.exclude);
    this.startedAt = deps.now();
    this.lastBeat = this.startedAt;
    for (const [externalId, doc] of known) if (doc.contentHash && !this.hashOwners.has(doc.contentHash)) this.hashOwners.set(doc.contentHash, externalId);
  }

  get stats(): SourceStats {
    return this.progress.stats;
  }

  inScope(url: string): boolean {
    return inHostScope(this.config.url, url, this.config.includeSubdomains);
  }

  wanted(url: string): boolean {
    return this.inScope(url) && crawlableLink(url) && this.filter(url) === "included";
  }

  enqueue(url: string, depth: number): void {
    const hash = urlHash(url);
    if (this.progress.seen.has(hash)) return;
    this.progress.seen.add(hash);
    this.progress.queue.push({ url, depth });
    this.stats.discovered += 1;
  }

  async checkpoint(): Promise<boolean> {
    if (this.ctx.signal.aborted) return this.halt("aborted");
    const now = this.deps.now();
    if (now - this.startedAt >= RUN_BUDGET_MS) return this.halt("time");
    if (this.session.bytes.used >= RUN_BYTES) return this.halt("bytes");
    if (now - this.lastBeat >= HEARTBEAT_MS) {
      this.lastBeat = now;
      if (!(await this.ctx.heartbeat())) return this.halt("lease");
    }
    return !this.stop;
  }

  halt(reason: StopReason): false {
    this.stop ??= reason;
    return false;
  }

  private markReached(url: string): void {
    this.progress.reached.add(urlHash(url));
  }

  private markKept(url: string): void {
    this.progress.kept.add(urlHash(url));
  }

  private async gone(url: string): Promise<void> {
    if (this.ctx.source.autoRemove && this.known.has(url)) {
      this.stats.removed += await this.ctx.remove([url]);
      this.known.delete(url);
    } else this.stats.skipped += 1;
  }

  private follows(item: QueueItem): (url: string) => boolean {
    const free = this.config.mode === "single" || (item.depth === 0 && item.url === this.config.url);
    return (url) => crawlableLink(url) && (free || this.inScope(url));
  }

  async visit(item: QueueItem): Promise<void> {
    const { url } = item;
    const knownDoc = this.known.get(url);
    const conditional = knownDoc && !this.progress.discover ? decodeRemoteVersion(knownDoc.remoteVersion) : undefined;
    const isStart = item.depth === 0 && url === this.config.url;
    let load;
    try {
      load = await this.session.load(url, {
        maxBytes: DOCUMENT_BYTES,
        accept: PAGE_ACCEPT,
        conditional,
        follows: this.follows(item),
      });
    } catch (err) {
      const code = err instanceof Error ? err.message : "";
      if (code === "CRAWL_ABORTED" || this.ctx.signal.aborted) {
        this.progress.queue.unshift(item);
        this.progress.fetched -= 1;
        this.halt("aborted");
        return;
      }
      if (code === "CRAWL_URL_BLOCKED" || code === "CRAWL_TOO_LARGE" || code === "CRAWL_UNSUPPORTED") {
        this.stats.skipped += 1;
        return;
      }
      this.stats.failed += 1;
      this.markKept(url);
      return;
    }
    if (load.outcome !== "fetched") {
      if (isStart && load.outcome === "robots" && (await this.session.robotsOf(load.url)).state === "unreachable") {
        this.stats.failed += 1;
        this.markKept(url);
        return;
      }
      if (isStart && load.outcome === "robots") this.startBlocked = true;
      this.stats.skipped += 1;
      return;
    }
    const { response } = load;
    if (response.status === 304) {
      this.stats.unchanged += 1;
      this.markReached(url);
      if (isStart) this.progress.startOk = true;
      return;
    }
    if (GONE.has(response.status)) {
      await this.gone(url);
      return;
    }
    if (response.status < 200 || response.status >= 300) {
      if (KEEP_STATUS.has(response.status) || response.status >= 500) {
        this.stats.failed += 1;
        this.markKept(url);
      } else this.stats.skipped += 1;
      return;
    }
    if (response.redirected) this.progress.seen.add(urlHash(response.url));
    if (isStart) this.progress.startOk = true;
    const kind = classifyContent(response.headers.get("content-type") ?? "", urlExtension(response.url), response.bytes);
    const remoteVersion = encodeRemoteVersion(response.headers);
    const headerRobots = this.config.respectRobots ? robotsHeader(response.headers) : { noindex: false, nofollow: false };
    if (kind.kind === "html") {
      await this.visitHtml(item, response.url, load.requested, response.redirected, response.bytes, remoteVersion, headerRobots);
      return;
    }
    if (kind.kind === "unsupported" || headerRobots.noindex || this.filter(url) !== "included") {
      this.stats.skipped += 1;
      return;
    }
    if (kind.kind === "text" && response.bytes.byteLength > PAGE_BYTES) {
      this.stats.skipped += 1;
      return;
    }
    const filename = documentFilename(url, kind.extension);
    const title = kind.kind === "text" ? textTitle(Buffer.from(response.bytes).toString("utf8"), filename) : filename;
    await this.store(url, { filename, title, contentType: kind.media, payload: response.bytes, remoteVersion });
  }

  private async visitHtml(
    item: QueueItem,
    finalUrl: string,
    requested: string,
    redirected: boolean,
    bytes: Uint8Array,
    remoteVersion: string,
    headerRobots: { noindex: boolean; nofollow: boolean },
  ): Promise<void> {
    if (bytes.byteLength > PAGE_BYTES) {
      this.stats.skipped += 1;
      return;
    }
    const html = Buffer.from(bytes).toString("utf8");
    const page = pageContent(html, { url: finalUrl, requested, redirected });
    const robots = this.config.respectRobots;
    const noindex = robots && (page.noindex || headerRobots.noindex);
    const nofollow = robots && (page.nofollow || headerRobots.nofollow);
    if (page.loginWall) {
      this.stats.skipped += 1;
      return;
    }
    if (this.progress.discover && !nofollow && item.depth < this.config.maxDepth) {
      for (const link of page.links) if (this.wanted(link)) this.enqueue(link, item.depth + 1);
    }
    if (this.config.mode === "site" && this.progress.discover && page.canonical && page.canonical !== item.url && page.canonical !== finalUrl) {
      if (this.wanted(page.canonical)) {
        this.enqueue(page.canonical, item.depth);
        this.stats.skipped += 1;
        return;
      }
    }
    if (noindex || page.soft404 || this.filter(item.url) !== "included") {
      this.stats.skipped += 1;
      return;
    }
    const document = pageDocument(page, documentFilename(item.url, "md").replace(/\.md$/, ""));
    if (!page.markdown.trim()) {
      this.stats.skipped += 1;
      return;
    }
    await this.store(item.url, {
      filename: documentFilename(item.url, "md"),
      title: page.title || documentFilename(item.url, "md"),
      contentType: "text/markdown",
      payload: Buffer.from(document, "utf8"),
      remoteVersion,
    });
  }

  private async store(
    url: string,
    doc: { filename: string; title: string; contentType: string; payload: Uint8Array; remoteVersion: string },
  ): Promise<void> {
    const hash = contentHash(doc.payload);
    const owner = this.hashOwners.get(hash);
    if (owner && owner !== url) {
      this.stats.skipped += 1;
      return;
    }
    this.hashOwners.set(hash, url);
    try {
      const outcome = await this.ctx.upsert({ externalId: url, ...doc });
      this.stats[outcome] += 1;
      this.markReached(url);
    } catch (err) {
      const code = err instanceof Error ? err.message : "";
      if (code === "STORAGE_LIMIT_REACHED") {
        this.fatal ??= { error: new Error(code) };
        this.halt("fatal");
        this.markKept(url);
        return;
      }
      this.stats.failed += 1;
      this.markKept(url);
    }
  }

  private async beat(): Promise<void> {
    if (this.stop) return;
    if (!(await this.ctx.heartbeat())) this.halt("lease");
  }

  async drain(): Promise<void> {
    const timer = setInterval(() => void this.beat().catch(() => this.halt("lease")), HEARTBEAT_MS);
    try {
      await this.dispatch();
    } finally {
      clearInterval(timer);
    }
  }

  private async dispatch(): Promise<void> {
    const running = new Set<Promise<void>>();
    for (;;) {
      while (this.progress.queue.length && running.size < CRAWL_CONCURRENCY && (await this.checkpoint())) {
        if (this.progress.fetched >= this.config.maxUrls) {
          this.progress.truncated = true;
          break;
        }
        const item = this.progress.queue.shift()!;
        this.progress.fetched += 1;
        const task: Promise<void> = this.visit(item)
          .catch((err: unknown) => {
            this.fatal ??= { error: err instanceof Error ? err : new Error("CRAWL_FAILED") };
            this.halt("fatal");
          })
          .finally(() => running.delete(task));
        running.add(task);
      }
      if (!running.size) break;
      await Promise.race(running);
      if (this.progress.fetched >= this.config.maxUrls && this.progress.queue.length) this.progress.truncated = true;
      if (this.progress.fetched >= this.config.maxUrls && !running.size) break;
    }
  }

  unreached(): string[] {
    const { reached, kept } = this.progress;
    return [...this.known.keys()].filter((id) => !reached.has(urlHash(id)) && !kept.has(urlHash(id)));
  }
}

function freshProgress(key: string, now: number): CrawlProgress {
  return {
    key,
    startedAt: now,
    queue: [],
    seen: new Set(),
    reached: new Set(),
    kept: new Set(),
    fetched: 0,
    truncated: false,
    discover: false,
    startOk: false,
    stats: emptyStats(),
  };
}

async function seed(run: CrawlRun): Promise<void> {
  const { config, ctx, known, progress } = run;
  const refreshOnly = !ctx.source.autoDiscover && ctx.source.lastSuccessAt !== null && known.size > 0;
  if (config.mode === "single") {
    run.enqueue(config.url, 0);
    return;
  }
  if (config.mode === "sitemap") {
    const urls = new Set<string>();
    const collected = await collectSitemapUrls(run.session, config, {
      maxBytes: RUN_BYTES / 2,
      onUrl: (url) => {
        if (!run.wanted(url) || (refreshOnly && !known.has(url)) || urls.has(url)) return true;
        if (urls.size >= config.maxUrls) return false;
        urls.add(url);
        return true;
      },
    });
    for (const url of urls) run.enqueue(url, 0);
    progress.truncated = !collected.complete;
    progress.startOk = true;
    return;
  }
  if (refreshOnly) {
    for (const url of known.keys()) if (run.wanted(url)) run.enqueue(url, 0);
    progress.startOk = true;
    return;
  }
  progress.discover = true;
  run.enqueue(config.url, 0);
}

function finalStats(run: CrawlRun): SourceStats {
  return { ...run.progress.stats };
}

export async function runCrawl(ctx: SourceRunContext, deps: CrawlDeps): Promise<SourceRunResult> {
  const config = crawlConfigOf(ctx.source.config);
  const key = configKey(config);
  const known = await ctx.known();
  const resumed = decodeProgress(ctx.source.cursor, key, emptyStats());
  const progress = resumed ?? freshProgress(key, deps.now());
  const run = new CrawlRun(ctx, deps, config, known, progress);
  if (!resumed) await seed(run);
  await run.drain();
  if (run.fatal) {
    await ctx.saveCursor(encodeProgress(progress));
    throw run.fatal.error;
  }
  if (run.stop) return { stats: finalStats(run), cursor: encodeProgress(progress), more: true };
  if (run.startBlocked) throw new Error("CRAWL_ROBOTS_DISALLOWED");
  if (config.mode !== "single" && !progress.startOk) throw new Error("CRAWL_START_FAILED");
  if (config.mode === "single" && progress.kept.has(urlHash(config.url)) && !progress.reached.has(urlHash(config.url))) {
    throw new Error("CRAWL_START_FAILED");
  }
  const healthy = progress.stats.failed * 2 <= Math.max(1, progress.fetched);
  if (ctx.source.autoRemove && !progress.truncated && healthy) {
    const stale = run.unreached();
    if (stale.length) progress.stats.removed += await ctx.remove(stale);
  }
  return { stats: finalStats(run), cursor: finishedCursor(deps.now()), more: false };
}

export const runCrawlSource: SourceRunner = (ctx) => runCrawl(ctx, defaultCrawlDeps());
