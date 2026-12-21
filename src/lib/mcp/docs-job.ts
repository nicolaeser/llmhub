import "server-only";

import { randomBytes } from "node:crypto";
import db from "@/lib/db/prisma";
import { open, seal } from "@/lib/crypto";
import { containsPattern } from "@/lib/db/like";
import { systemPrincipal } from "@/lib/gateway/access/system-principal";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { apiDocumentText } from "@/lib/mcp/api-formats/document-text";
import { docsSections, endpointHints } from "@/lib/mcp/docs-content";
import { docsCrawlLimits, docsUrlKey, emptyDocsStats, runDocsCrawl, specUrl } from "@/lib/mcp/docs-crawl";
import { sameSite } from "@/lib/mcp/docs-login";
import { guardedFetch } from "@/lib/mcp/transport";
import { checkServerUrl } from "@/lib/mcp/url-guard";
import { featureModel } from "@/lib/models/feature-models";
import { abortableSleep } from "@/lib/rag/crawl/fetch";
import { extractDocument } from "@/lib/rag/extract";
import { ocrDocument } from "@/lib/rag/models";
import { MCP_DOCS_AUTH_TYPES } from "@/schemas/mcp";
import type { McpDocsAuthType } from "@/types/mcp";
import type {
  McpDocsCrawlConfig,
  McpDocsCrawlInput,
  McpDocsCrawlLimits,
  McpDocsCrawlStats,
  McpDocsCrawlStatus,
  McpDocsCrawlStore,
  McpDocsCrawlView,
  McpDocsDocumentText,
  McpDocsEndpointHint,
  McpDocsManualPage,
  McpDocsPageFilter,
  McpDocsPageKind,
  McpDocsPageList,
  McpDocsPageStatus,
  McpDocsPageText,
  McpDocsPageView,
  McpDocsQueued,
  McpDocsReason,
  McpDocsRecord,
  McpDocsResume,
  McpDocsSpecText,
  McpDocsStoredLink,
} from "@/types/mcp-docs";

export type McpDocsActor = { userId: string };

const LEASE_MS = 2 * 60_000;
const CONCURRENCY = 2;
const ERROR_CHARS = 500;
const PAGE_LIST_DEFAULT = 50;
const PAGE_LIST_MAX = 500;
const ROW_CHUNK = 500;
const SETTLE_PARALLEL = 16;
const TEXT_BATCH = 100;
const MAX_ADDED_URLS = 500;
const MAX_MANUAL_PAGES = 50;
const MAX_TITLE = 200;
const STATE_KEY = Symbol.for("llmhub.mcp.docs-crawls");
const BUILDER_FEATURE = "mcp_builder";
const ACTIVE: McpDocsCrawlStatus[] = ["queued", "running"];
const FINISHED: McpDocsCrawlStatus[] = ["done", "failed", "cancelled"];
const RETRY_REASONS: McpDocsReason[] = ["time_limit", "byte_limit", "cancelled"];
const CRAWL_STATUSES = new Set<McpDocsCrawlStatus>(["queued", "running", "done", "failed", "cancelled"]);
const PAGE_STATUSES = new Set<McpDocsPageStatus>(["queued", "indexed", "skipped", "failed"]);
const PAGE_KINDS = new Set<McpDocsPageKind>(["page", "spec", "file"]);

type CrawlRow = NonNullable<Awaited<ReturnType<typeof crawlRow>>>;

function crawlRow(id: string) {
  return db.orm.public.McpDocsCrawl.where({ id }).first();
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function authType(value: unknown): McpDocsAuthType {
  return (MCP_DOCS_AUTH_TYPES as readonly string[]).includes(text(value)) ? (value as McpDocsAuthType) : "none";
}

function configOf(raw: unknown): McpDocsCrawlConfig {
  const value = record(raw);
  const links = Array.isArray(value.links) ? value.links.map(record) : [];
  return {
    links: links
      .filter((link) => URL.canParse(text(link.url)))
      .map((link) => ({
        url: text(link.url),
        internal: link.internal === true,
        crawl: link.crawl !== false,
        auth: authType(link.auth),
        name: text(link.name),
        secret: text(link.secret),
      })),
    limits: docsCrawlLimits(record(value.limits) as Partial<McpDocsCrawlLimits>),
    respectRobots: value.respectRobots !== false,
    scope: value.scope === "site" ? "site" : "prefix",
  };
}

function statsOf(raw: unknown): McpDocsCrawlStats {
  const value = { ...record(raw) };
  delete value.purgedAt;
  return { ...emptyDocsStats(), ...(value as Partial<McpDocsCrawlStats>), reasons: record(value.reasons) as McpDocsCrawlStats["reasons"] };
}

export function purgedAtOf(row: { stats: unknown }): string | null {
  const value = record(row.stats).purgedAt;
  return typeof value === "string" && value ? value : null;
}

export function purgedStats(row: { stats: unknown }, at: Date): Record<string, unknown> {
  return { ...record(row.stats), purgedAt: at.toISOString() };
}

export async function crawlDocsStored(crawlId: string): Promise<boolean> {
  const row = await db.orm.public.McpDocsCrawl.where({ id: crawlId }).select("stats").first();
  return Boolean(row && !purgedAtOf(row));
}

function assertStored(row: CrawlRow): void {
  if (purgedAtOf(row)) throw new Error("MCP_DOCS_PURGED");
}

function openedLinks(config: McpDocsCrawlConfig): McpDocsStoredLink[] {
  return config.links.map((link) => ({ ...link, secret: link.secret ? open(link.secret) : "" }));
}

function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

function statusOf(value: string): McpDocsCrawlStatus {
  return CRAWL_STATUSES.has(value as McpDocsCrawlStatus) ? (value as McpDocsCrawlStatus) : "failed";
}

function pageStatusOf(value: string): McpDocsPageStatus {
  return PAGE_STATUSES.has(value as McpDocsPageStatus) ? (value as McpDocsPageStatus) : "skipped";
}

function pageKindOf(value: string): McpDocsPageKind {
  return PAGE_KINDS.has(value as McpDocsPageKind) ? (value as McpDocsPageKind) : "page";
}

function clean(value: string): string {
  return value.split("\u0000").join("");
}

async function ownedCrawl(crawlId: string, actor: McpDocsActor): Promise<CrawlRow | null> {
  if (!crawlId || !actor.userId) return null;
  return db.orm.public.McpDocsCrawl.where({ id: crawlId, createdById: actor.userId }).first();
}

async function liveCounts(crawlId: string): Promise<Record<McpDocsPageStatus, number>> {
  const rows = await db.orm.public.McpDocsPage.where({ crawlId })
    .groupBy("status")
    .aggregate((aggregate) => ({ count: aggregate.count() }));
  const counts: Record<McpDocsPageStatus, number> = { queued: 0, indexed: 0, skipped: 0, failed: 0 };
  for (const row of rows) counts[pageStatusOf(String(row.status))] += Number(row.count);
  return counts;
}

async function crawlView(row: CrawlRow): Promise<McpDocsCrawlView> {
  const config = configOf(row.config);
  const purgedAt = purgedAtOf(row);
  const stats = statsOf(row.stats);
  const counts = purgedAt
    ? { queued: stats.queued, indexed: stats.indexed, skipped: stats.skipped, failed: stats.failed }
    : await liveCounts(row.id);
  return {
    id: row.id,
    status: statusOf(row.status),
    serverId: row.serverId ?? null,
    links: config.links.map((link) => ({ url: link.url, auth: link.auth, crawl: link.crawl, internal: link.internal })),
    limits: config.limits,
    respectRobots: config.respectRobots,
    scope: config.scope,
    stats: { ...stats, ...counts, found: counts.queued + counts.indexed + counts.skipped + counts.failed },
    error: row.error,
    startedAt: iso(row.startedAt),
    finishedAt: iso(row.finishedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    purgedAt,
  };
}

function manualRows(crawlId: string, pages: McpDocsManualPage[]) {
  let pasted = 0;
  return pages.slice(0, MAX_MANUAL_PAGES).map((page, index) => {
    const name = [...page.name]
      .filter((char) => char.charCodeAt(0) >= 32)
      .join("")
      .trim()
      .slice(0, MAX_TITLE);
    const url =
      page.kind === "file" || name ? `upload:${index + 1}/${name || "file"}` : (pasted += 1) === 1 ? "text:pasted" : `text:pasted-${pasted}`;
    const spec = apiDocumentText(page.text);
    const body = clean(spec ? spec.text : page.text);
    return {
      crawlId,
      url,
      title: name,
      status: "indexed",
      reason: spec?.converted ? "converted_spec" : "",
      kind: spec ? "spec" : page.kind,
      text: body,
      bytes: Buffer.byteLength(body),
      contentHash: "",
      depth: 0,
      attempts: 0,
      fetchedAt: new Date(),
    };
  });
}

function checkedLinks(input: McpDocsCrawlInput): McpDocsStoredLink[] {
  return input.links.map((link) => {
    const target = URL.canParse(link.url) ? new URL(link.url) : null;
    if (target) target.hash = "";
    const verdict = checkServerUrl(target?.href ?? link.url, link.internal);
    if (!verdict.ok) throw new Error(verdict.code);
    return {
      url: verdict.url.href,
      internal: link.internal,
      crawl: link.crawl,
      auth: link.auth,
      name: link.name,
      secret: link.auth === "none" || !link.secret ? "" : seal(link.secret),
    };
  });
}

export async function startCrawl(input: McpDocsCrawlInput, actor: McpDocsActor): Promise<string> {
  const pages = input.pages ?? [];
  if (!input.links.length && !pages.length) throw new Error("VALIDATION");
  const config: McpDocsCrawlConfig = {
    links: checkedLinks(input),
    limits: docsCrawlLimits(input.limits),
    respectRobots: input.respectRobots ?? true,
    scope: input.scope === "site" ? "site" : "prefix",
  };
  const row = await db.orm.public.McpDocsCrawl.create({
    createdById: actor.userId,
    serverId: input.serverId ?? null,
    status: "queued",
    config,
    stats: emptyDocsStats(),
  });
  if (pages.length) await db.orm.public.McpDocsPage.createAndCount(manualRows(row.id, pages), { onConflict: "skip" });
  kickDocsCrawls();
  return row.id;
}

export async function crawlStatus(crawlId: string, actor: McpDocsActor): Promise<McpDocsCrawlView | null> {
  const row = await ownedCrawl(crawlId, actor);
  return row ? crawlView(row) : null;
}

export async function cancelCrawl(crawlId: string, actor: McpDocsActor): Promise<McpDocsCrawlView | null> {
  const row = await ownedCrawl(crawlId, actor);
  if (!row) return null;
  const now = new Date();
  await db.orm.public.McpDocsCrawl.where({ id: row.id })
    .where((crawl) => crawl.status.in(ACTIVE))
    .updateAndCount({ status: "cancelled", finishedAt: now, leaseUntil: null, leaseToken: "" });
  await db.orm.public.McpDocsPage.where({ crawlId: row.id, status: "queued" }).updateAndCount({ status: "skipped", reason: "cancelled" });
  return crawlStatus(crawlId, actor);
}

async function requeue(row: CrawlRow, config: McpDocsCrawlConfig): Promise<void> {
  const stats = statsOf(row.stats);
  const now = new Date();
  await db.orm.public.McpDocsCrawl.where({ id: row.id })
    .where((crawl, { fns }) => fns.and(crawl.status.in(FINISHED), fns.or(crawl.leaseUntil.isNull(), crawl.leaseUntil.lt(now))))
    .updateAndCount({
      status: "queued",
      config,
      stats: { ...stats, elapsedMs: 0, truncated: null },
      error: "",
      finishedAt: null,
      leaseUntil: null,
      leaseToken: "",
    });
  kickDocsCrawls();
}

export async function retryFailed(
  crawlId: string,
  actor: McpDocsActor,
  options: { limits?: Partial<McpDocsCrawlLimits> } = {},
): Promise<McpDocsCrawlView | null> {
  const row = await ownedCrawl(crawlId, actor);
  if (!row) return null;
  assertStored(row);
  if (!FINISHED.includes(statusOf(row.status))) return crawlView(row);
  const config = configOf(row.config);
  const before = config.limits;
  const limits = docsCrawlLimits({ ...before, ...options.limits });
  config.limits = limits;
  await db.orm.public.McpDocsPage.where({ crawlId: row.id })
    .where((page, { fns }) =>
      fns.or(
        page.status.eq("failed"),
        fns.and(page.status.eq("skipped"), page.reason.in(RETRY_REASONS)),
        ...(limits.pages > before.pages ? [fns.and(page.status.eq("skipped"), page.reason.eq("page_limit"))] : []),
        ...(limits.depth > before.depth
          ? [fns.and(page.status.eq("skipped"), page.reason.eq("depth_limit"), page.depth.lte(limits.depth))]
          : []),
      ),
    )
    .updateAndCount({ status: "queued", reason: "" });
  await requeue(row, config);
  return crawlStatus(crawlId, actor);
}

export async function recrawl(
  crawlId: string,
  actor: McpDocsActor,
  options: { limits?: Partial<McpDocsCrawlLimits>; respectRobots?: boolean } = {},
): Promise<string | null> {
  const row = await ownedCrawl(crawlId, actor);
  if (!row) return null;
  const config = configOf(row.config);
  const next: McpDocsCrawlConfig = {
    ...config,
    limits: docsCrawlLimits({ ...config.limits, ...options.limits }),
    respectRobots: options.respectRobots ?? config.respectRobots,
  };
  const created = await db.orm.public.McpDocsCrawl.create({
    createdById: actor.userId,
    serverId: row.serverId ?? null,
    status: "queued",
    config: next,
    stats: emptyDocsStats(),
  });
  const manual = await db.orm.public.McpDocsPage.where({ crawlId: row.id, status: "indexed" })
    .where((page, { fns }) => fns.or(page.url.like("upload:%"), page.url.like("text:%")))
    .all();
  if (manual.length) {
    await db.orm.public.McpDocsPage.createAndCount(
      manual.map((page) => ({
        crawlId: created.id,
        url: page.url,
        title: page.title,
        status: "indexed",
        reason: page.reason,
        kind: page.kind,
        text: page.text,
        bytes: page.bytes,
        contentHash: page.contentHash,
        depth: 0,
        attempts: 0,
        fetchedAt: page.fetchedAt,
      })),
      { onConflict: "skip" },
    );
  }
  kickDocsCrawls();
  return created.id;
}

export async function addCrawlUrls(crawlId: string, actor: McpDocsActor, urls: string[]): Promise<McpDocsCrawlView | null> {
  const row = await ownedCrawl(crawlId, actor);
  if (!row) return null;
  assertStored(row);
  const config = configOf(row.config);
  const items: { crawlId: string; url: string; status: string; kind: McpDocsPageKind; depth: number }[] = [];
  for (const raw of urls.slice(0, MAX_ADDED_URLS)) {
    if (!URL.canParse(raw)) continue;
    const target = new URL(raw);
    const link = config.links.find((entry) => sameSite(new URL(entry.url), target));
    if (!link || !checkServerUrl(target.href, link.internal).ok) continue;
    const url = docsUrlKey(target, { type: link.auth, name: link.name, secret: "" });
    if (!url) continue;
    items.push({ crawlId: row.id, url: url.href, status: "queued", kind: specUrl(url) ? "spec" : "page", depth: 1 });
  }
  if (items.length) {
    await db.orm.public.McpDocsPage.createAndCount(items, { onConflict: "skip" });
    if (FINISHED.includes(statusOf(row.status))) await requeue(row, config);
  }
  return crawlStatus(crawlId, actor);
}

function pageView(row: {
  id: string;
  url: string;
  title: string;
  status: string;
  reason: string;
  kind: string;
  bytes: number;
  depth: number;
  attempts: number;
  fetchedAt: Date | null;
}): McpDocsPageView {
  return {
    id: row.id,
    url: row.url,
    title: row.title,
    status: pageStatusOf(row.status),
    reason: row.reason as McpDocsReason,
    kind: pageKindOf(row.kind),
    bytes: row.bytes,
    depth: row.depth,
    attempts: row.attempts,
    fetchedAt: iso(row.fetchedAt),
  };
}

export async function listCrawlPages(crawlId: string, actor: McpDocsActor, filter: McpDocsPageFilter = {}): Promise<McpDocsPageList | null> {
  const row = await ownedCrawl(crawlId, actor);
  if (!row) return null;
  const limit = Math.min(Math.max(1, Math.floor(filter.limit ?? PAGE_LIST_DEFAULT)), PAGE_LIST_MAX);
  const statuses = filter.status === undefined ? [] : Array.isArray(filter.status) ? filter.status : [filter.status];
  const query = filter.query?.trim() ?? "";
  let pages = db.orm.public.McpDocsPage.where({ crawlId: row.id });
  if (statuses.length) pages = pages.where((page) => page.status.in(statuses));
  if (filter.kind) pages = pages.where({ kind: filter.kind });
  if (filter.reason !== undefined) pages = pages.where({ reason: filter.reason });
  if (query) pages = pages.where((page, { fns }) => fns.or(page.url.ilike(containsPattern(query)), page.title.ilike(containsPattern(query))));
  if (filter.cursor) pages = pages.where((page) => page.id.gt(filter.cursor!));
  const rows = await pages
    .orderBy((page) => page.id.asc())
    .select("id", "url", "title", "status", "reason", "kind", "bytes", "depth", "attempts", "fetchedAt")
    .limit(limit + 1)
    .all();
  const more = rows.length > limit;
  const list = rows.slice(0, limit).map(pageView);
  return { pages: list, next: more ? list.at(-1)!.id : null };
}

export async function readCrawlPage(crawlId: string, actor: McpDocsActor, url: string): Promise<McpDocsPageText | null> {
  const row = await ownedCrawl(crawlId, actor);
  if (!row) return null;
  const page = await db.orm.public.McpDocsPage.where({ crawlId: row.id, url }).first();
  if (!page) return null;
  const hinted = page.status === "indexed" && page.kind !== "spec";
  return {
    ...pageView(page),
    text: page.text,
    sections: page.kind === "spec" ? [] : docsSections(page.text),
    hints: hinted ? endpointHints(page.text, page.url) : [],
  };
}

export async function crawlSpecs(crawlId: string, actor: McpDocsActor): Promise<McpDocsSpecText[] | null> {
  const row = await ownedCrawl(crawlId, actor);
  if (!row) return null;
  const specs = await db.orm.public.McpDocsPage.where({ crawlId: row.id, status: "indexed", kind: "spec" })
    .orderBy((page) => page.id.asc())
    .select("url", "title", "text")
    .all();
  return specs.map((spec) => ({ url: spec.url, title: spec.title, text: spec.text }));
}

async function* pageTexts(
  crawlId: string,
  kinds: McpDocsPageKind[],
  webOnly: boolean,
): AsyncGenerator<{ id: string; url: string; text: string }[]> {
  let cursor = "";
  for (;;) {
    let query = db.orm.public.McpDocsPage.where({ crawlId, status: "indexed" }).where((page) => page.kind.in(kinds));
    if (webOnly) query = query.where((page) => page.url.like("http%"));
    if (cursor) query = query.where((page) => page.id.gt(cursor));
    const batch = await query
      .orderBy((page) => page.id.asc())
      .select("id", "url", "text")
      .limit(TEXT_BATCH)
      .all();
    if (!batch.length) return;
    cursor = batch.at(-1)!.id;
    yield batch;
    if (batch.length < TEXT_BATCH) return;
  }
}

export async function crawlEndpointHints(crawlId: string, actor: McpDocsActor): Promise<McpDocsEndpointHint[] | null> {
  const row = await ownedCrawl(crawlId, actor);
  if (!row) return null;
  const best = new Map<string, McpDocsEndpointHint>();
  for await (const batch of pageTexts(row.id, ["page", "file"], false)) {
    for (const page of batch) {
      for (const hint of endpointHints(page.text, page.url)) {
        const key = `${hint.method} ${hint.host}${hint.path}`;
        const current = best.get(key);
        if (!current || hint.params.length > current.params.length) best.set(key, hint);
      }
    }
  }
  return [...best.values()];
}

function documentText(): McpDocsDocumentText {
  return async (file) => {
    const name = new URL(file.url).pathname.split("/").pop() || "document.pdf";
    const extraction = extractDocument({ filename: name, contentType: file.contentType, payload: file.bytes });
    if (extraction.kind === "text") return extraction.text;
    if (extraction.kind !== "ocr") return null;
    const model = await featureModel("knowledge", "ocr");
    if (!model) return null;
    return ocrDocument({
      principal: systemPrincipal(BUILDER_FEATURE),
      endpoint: "mcp_builder:docs_crawl",
      model,
      document: extraction.document,
    });
  };
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
  return out;
}

function databaseStore(crawlId: string, token: string, onLost: () => void): McpDocsCrawlStore {
  return {
    async resume(): Promise<McpDocsResume> {
      const rows = await db.orm.public.McpDocsPage.where({ crawlId }).select("url", "status", "kind", "depth", "contentHash").all();
      const crawl = await crawlRow(crawlId);
      const known = new Map<string, McpDocsPageStatus>();
      const queued: McpDocsQueued[] = [];
      const hashes = new Map<string, string>();
      for (const row of rows) {
        const status = pageStatusOf(row.status);
        known.set(row.url, status);
        if (status === "queued" && /^https?:/.test(row.url)) {
          queued.push({ url: row.url, depth: row.depth, via: "manual", kind: pageKindOf(row.kind), role: "page", site: 0 });
        }
        if (status === "indexed" && row.contentHash) hashes.set(row.contentHash, row.url);
      }
      return { known, queued, hashes, stats: crawl && Object.keys(record(crawl.stats)).length ? statsOf(crawl.stats) : null };
    },
    async enqueue(items: McpDocsQueued[]): Promise<void> {
      for (const part of chunks(items, ROW_CHUNK)) {
        await db.orm.public.McpDocsPage.createAndCount(
          part.map((item) => ({ crawlId, url: item.url, status: "queued", kind: item.kind, depth: item.depth })),
          { onConflict: "skip" },
        );
      }
    },
    async settle(records: McpDocsRecord[]): Promise<void> {
      for (const part of chunks(records, SETTLE_PARALLEL)) {
        await Promise.all(
          part.map((entry) => {
            const data = {
              title: clean(entry.title).slice(0, MAX_TITLE),
              status: entry.status,
              reason: entry.reason,
              kind: entry.kind,
              text: clean(entry.text),
              bytes: entry.bytes,
              contentHash: entry.contentHash,
              depth: entry.depth,
              attempts: entry.attempts,
              fetchedAt: entry.fetchedAt,
            };
            return db.orm.public.McpDocsPage.upsert({
              conflictOn: { crawlId, url: entry.url } as never,
              create: { crawlId, url: entry.url, ...data },
              update: data,
            });
          }),
        );
      }
    },
    async progress(stats: McpDocsCrawlStats): Promise<boolean> {
      const renewed = await db.orm.public.McpDocsCrawl.where({ id: crawlId, status: "running", leaseToken: token }).updateAndCount({
        stats,
        leaseUntil: new Date(Date.now() + LEASE_MS),
      });
      if (renewed !== 1) onLost();
      return renewed === 1;
    },
    async *indexedTexts() {
      for await (const batch of pageTexts(crawlId, ["page"], true)) yield batch.map((page) => ({ url: page.url, text: page.text }));
    },
    async rewrite(url: string, value: string): Promise<void> {
      await db.orm.public.McpDocsPage.where({ crawlId, url }).updateAndCount({ text: clean(value) });
    },
  };
}

function claimable(now: Date) {
  return db.orm.public.McpDocsCrawl.where((crawl, { fns }) =>
    fns.or(
      fns.and(crawl.status.eq("queued"), fns.or(crawl.leaseUntil.isNull(), crawl.leaseUntil.lt(now))),
      fns.and(crawl.status.eq("running"), crawl.leaseUntil.lt(now)),
    ),
  );
}

async function claimNext(): Promise<{ row: CrawlRow; token: string } | null> {
  for (let tries = 0; tries < 5; tries += 1) {
    const now = new Date();
    const next = await claimable(now)
      .orderBy((crawl) => crawl.createdAt.asc())
      .select("id", "status", "leaseUntil")
      .first();
    if (!next) return null;
    const token = randomBytes(16).toString("hex");
    const claimed = await db.orm.public.McpDocsCrawl.where({ id: next.id, status: next.status })
      .where((crawl) => (next.leaseUntil ? crawl.leaseUntil.eq(next.leaseUntil) : crawl.leaseUntil.isNull()))
      .updateAndCount({ status: "running", leaseUntil: new Date(now.getTime() + LEASE_MS), leaseToken: token });
    if (claimed !== 1) continue;
    await db.orm.public.McpDocsCrawl.where({ id: next.id, startedAt: null }).updateAndCount({ startedAt: now });
    const row = await crawlRow(next.id);
    if (row) return { row, token };
  }
  return null;
}

async function settleCrawl(
  id: string,
  token: string,
  data: { status: McpDocsCrawlStatus; error: string; stats?: McpDocsCrawlStats },
): Promise<void> {
  await db.orm.public.McpDocsCrawl.where({ id, status: "running", leaseToken: token }).updateAndCount({
    status: data.status,
    error: data.error.slice(0, ERROR_CHARS),
    ...(data.stats ? { stats: data.stats } : {}),
    finishedAt: new Date(),
    leaseUntil: null,
    leaseToken: "",
  });
}

export async function runClaimedCrawl(
  row: CrawlRow,
  token: string,
  deps: Partial<Parameters<typeof runDocsCrawl>[0]["deps"]> = {},
): Promise<void> {
  const controller = new AbortController();
  const config = configOf(row.config);
  try {
    const outcome = await runDocsCrawl({
      config: { ...config, links: openedLinks(config) },
      store: databaseStore(row.id, token, () => controller.abort()),
      signal: controller.signal,
      deps: {
        fetchFor: (link) => guardedFetch(link.internal),
        now: Date.now,
        sleep: abortableSleep,
        random: Math.random,
        documentText: documentText(),
        ...deps,
      },
    });
    if (outcome.stopped === "cancelled") return;
    const counts = await liveCounts(row.id);
    const empty = counts.indexed === 0;
    const error = empty ? (outcome.startErrors[0] ?? (config.links.length ? "MCP_BUILDER_FETCH" : "")) : "";
    await settleCrawl(row.id, token, { status: empty && error ? "failed" : "done", error, stats: outcome.stats });
    logger.info("mcp.docs_crawl_finished", {
      crawlId: row.id,
      indexed: counts.indexed,
      skipped: counts.skipped,
      failed: counts.failed,
      truncated: outcome.stats.truncated ?? "",
    });
  } catch (err) {
    logger.warn("mcp.docs_crawl_failed", { crawlId: row.id, ...errorFields(err) });
    const message = err instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(err.message) ? err.message : "MCP_BUILDER_FETCH";
    await settleCrawl(row.id, token, { status: "failed", error: message });
  }
}

type CrawlState = { running: number };

function crawlState(): CrawlState {
  const g = globalThis as unknown as Record<symbol, CrawlState>;
  g[STATE_KEY] ??= { running: 0 };
  return g[STATE_KEY];
}

async function drain(): Promise<void> {
  const state = crawlState();
  state.running += 1;
  try {
    for (;;) {
      const claimed = await claimNext();
      if (!claimed) return;
      await runClaimedCrawl(claimed.row, claimed.token);
    }
  } finally {
    state.running -= 1;
  }
}

export function kickDocsCrawls(): void {
  for (let slot = crawlState().running; slot < CONCURRENCY; slot += 1) {
    void drain().catch((err) => {
      logger.error("mcp.docs_crawl_drain_failed", errorFields(err));
    });
  }
}

export async function runDueDocsCrawls(now = new Date()): Promise<number> {
  const { count } = await claimable(now).aggregate((aggregate) => ({ count: aggregate.count() }));
  if (count) kickDocsCrawls();
  return Number(count);
}
