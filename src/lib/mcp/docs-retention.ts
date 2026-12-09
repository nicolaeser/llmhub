import "server-only";

import { randomBytes } from "node:crypto";
import db from "@/lib/db/prisma";
import type { JsonValue } from "@/lib/db/types";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { purgedAtOf, purgedStats } from "@/lib/mcp/docs-job";

export const DOCS_PURGE_LEASE_MS = 2 * 60_000;
export const DOCS_PURGE_BATCH = 2_000;
export const DOCS_PURGE_BUDGET_MS = 20_000;
const CANDIDATES = 25;
const FINISHED_CRAWLS = ["done", "failed", "cancelled"];
const OPEN_BUILDS = ["waiting", "queued", "indexing", "drafting"];

export type DocsPurgeOptions = { batch?: number; budgetMs?: number; clock?: () => number };

export type DocsPurgeResult = { crawls: number; rows: number; more: boolean };

export async function protectedDocsCrawls(cutoff: Date): Promise<Set<string>> {
  const recent = await db.orm.public.McpDocsBuild.where((build, { fns }) =>
    fns.or(build.status.in(OPEN_BUILDS), build.finishedAt.gte(cutoff), fns.and(build.finishedAt.isNull(), build.updatedAt.gte(cutoff))),
  )
    .select("crawlId")
    .all();
  const kept = new Set(recent.map((build) => build.crawlId));
  const built = await db.orm.public.McpDocsBuild.where({ status: "done" })
    .where((build) => build.serverId.isNotNull())
    .orderBy([(build) => build.finishedAt.desc(), (build) => build.createdAt.desc()])
    .select("serverId", "crawlId")
    .all();
  const servers = new Set<string>();
  for (const build of built) {
    if (!build.serverId || servers.has(build.serverId)) continue;
    servers.add(build.serverId);
    kept.add(build.crawlId);
  }
  const crawled = await db.orm.public.McpDocsCrawl.where({ status: "done" })
    .where((crawl) => crawl.serverId.isNotNull())
    .orderBy((crawl) => crawl.createdAt.desc())
    .select("id", "serverId", "stats")
    .all();
  const reused = new Set<string>();
  for (const crawl of crawled) {
    if (!crawl.serverId || reused.has(crawl.serverId) || purgedAtOf(crawl)) continue;
    reused.add(crawl.serverId);
    kept.add(crawl.id);
  }
  return kept;
}

function expired(cutoff: Date, now: Date) {
  return db.orm.public.McpDocsCrawl.where((crawl, { fns }) =>
    fns.and(
      crawl.status.in(FINISHED_CRAWLS),
      fns.or(crawl.finishedAt.lt(cutoff), fns.and(crawl.finishedAt.isNull(), crawl.updatedAt.lt(cutoff))),
      fns.or(crawl.leaseUntil.isNull(), crawl.leaseUntil.lt(now)),
      fns.or(crawl.pages.some(), crawl.chunks.some()),
    ),
  );
}

async function claim(id: string, now: Date): Promise<string | null> {
  const token = randomBytes(16).toString("hex");
  const claimed = await db.orm.public.McpDocsCrawl.where({ id })
    .where((crawl, { fns }) => fns.and(crawl.status.in(FINISHED_CRAWLS), fns.or(crawl.leaseUntil.isNull(), crawl.leaseUntil.lt(now))))
    .updateAndCount({ leaseUntil: new Date(now.getTime() + DOCS_PURGE_LEASE_MS), leaseToken: token });
  return claimed === 1 ? token : null;
}

async function renew(id: string, token: string, now: number): Promise<boolean> {
  const renewed = await db.orm.public.McpDocsCrawl.where({ id, leaseToken: token }).updateAndCount({
    leaseUntil: new Date(now + DOCS_PURGE_LEASE_MS),
  });
  return renewed === 1;
}

async function release(id: string, token: string): Promise<void> {
  await db.orm.public.McpDocsCrawl.where({ id, leaseToken: token }).updateAndCount({ leaseUntil: null, leaseToken: "" });
}

async function deleteChunks(crawlId: string, take: number): Promise<number> {
  const rows = await db.orm.public.McpDocsChunk.where({ crawlId }).select("id").limit(take).all();
  if (!rows.length) return 0;
  return db.orm.public.McpDocsChunk.where((chunk) => chunk.id.in(rows.map((row) => row.id))).deleteAndCount();
}

async function deletePages(crawlId: string, take: number): Promise<number> {
  const rows = await db.orm.public.McpDocsPage.where({ crawlId }).select("id").limit(take).all();
  if (!rows.length) return 0;
  return db.orm.public.McpDocsPage.where((page) => page.id.in(rows.map((row) => row.id))).deleteAndCount();
}

async function purgeCrawl(
  id: string,
  token: string,
  options: Required<Pick<DocsPurgeOptions, "batch">> & { clock: () => number; deadline: number },
): Promise<{ rows: number; finished: boolean }> {
  let rows = 0;
  for (const step of [deleteChunks, deletePages]) {
    for (;;) {
      if (options.clock() >= options.deadline) return { rows, finished: false };
      const removed = await step(id, options.batch);
      rows += removed;
      if (removed < options.batch) break;
      if (!(await renew(id, token, options.clock()))) return { rows, finished: false };
    }
  }
  return { rows, finished: true };
}

export async function purgeExpiredDocs(retentionDays: number, now = new Date(), options: DocsPurgeOptions = {}): Promise<DocsPurgeResult> {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return { crawls: 0, rows: 0, more: false };
  const clock = options.clock ?? Date.now;
  const deadline = clock() + (options.budgetMs ?? DOCS_PURGE_BUDGET_MS);
  const batch = Math.max(1, options.batch ?? DOCS_PURGE_BATCH);
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000);
  const kept = await protectedDocsCrawls(cutoff);
  const query = expired(cutoff, now);
  const candidates = await (kept.size ? query.where((crawl) => crawl.id.notIn([...kept])) : query)
    .orderBy((crawl) => crawl.updatedAt.asc())
    .select("id")
    .limit(CANDIDATES)
    .all();
  if (!candidates.length) return { crawls: 0, rows: 0, more: false };
  let crawls = 0;
  let rows = 0;
  for (const candidate of candidates) {
    if (clock() >= deadline) return { crawls, rows, more: true };
    const token = await claim(candidate.id, now);
    if (!token) continue;
    try {
      if ((await protectedDocsCrawls(cutoff)).has(candidate.id)) continue;
      const row = await db.orm.public.McpDocsCrawl.where({ id: candidate.id, leaseToken: token }).select("stats").first();
      if (!row) continue;
      if (!purgedAtOf(row)) {
        await db.orm.public.McpDocsCrawl.where({ id: candidate.id, leaseToken: token }).updateAndCount({
          stats: purgedStats(row, now) as JsonValue,
        });
      }
      const purged = await purgeCrawl(candidate.id, token, { batch, clock, deadline });
      rows += purged.rows;
      if (purged.finished) crawls += 1;
      if (!purged.finished) return { crawls, rows, more: true };
    } catch (err) {
      logger.warn("mcp.docs_purge_failed", { crawlId: candidate.id, ...errorFields(err) });
    } finally {
      await release(candidate.id, token);
    }
  }
  if (crawls || rows) logger.info("mcp.docs_purged", { crawls, rows, retentionDays });
  return { crawls, rows, more: candidates.length >= CANDIDATES };
}
