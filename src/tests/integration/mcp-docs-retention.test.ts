import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { loadMcpBuild, retryMcpBuildOperations, retryMcpBuildPages, reuseMcpBuildDocs } from "@/lib/mcp/docs-build";
import { protectedDocsCrawls, purgeExpiredDocs } from "@/lib/mcp/docs-retention";
import { emptyDocsStats } from "@/lib/mcp/docs-crawl";
import { closeDatabase, uniqueName } from "./support/database";
import { sessionOf, TestData } from "./support/fixtures";

const DAY = 86_400_000;
const NOW = new Date("2026-12-09T12:00:00Z");
const data = new TestData();
const serverIds: string[] = [];

afterAll(async () => {
  for (const id of serverIds) await db.orm.public.McpServer.where({ id }).deleteAndCount();
  await data.cleanup();
  await closeDatabase();
});

function daysAgo(days: number): Date {
  return new Date(NOW.getTime() - days * DAY);
}

async function crawlWithPages(
  userId: string,
  input: { status?: string; finished?: number; serverId?: string | null; pages?: number; lease?: Date },
) {
  const finishedAt = input.finished === undefined ? null : daysAgo(input.finished);
  const crawl = await db.orm.public.McpDocsCrawl.create({
    createdById: userId,
    serverId: input.serverId ?? null,
    status: input.status ?? "done",
    config: { links: [{ url: "https://docs.example.test/api/", internal: false, crawl: true, auth: "none", name: "", secret: "" }] },
    stats: { ...emptyDocsStats(), indexed: input.pages ?? 2, found: input.pages ?? 2 },
    finishedAt,
    leaseUntil: input.lease ?? null,
  });
  await db.orm.public.McpDocsCrawl.where({ id: crawl.id }).updateAndCount({ updatedAt: finishedAt ?? daysAgo(90) });
  for (let index = 0; index < (input.pages ?? 2); index += 1) {
    const page = await db.orm.public.McpDocsPage.create({
      crawlId: crawl.id,
      url: `https://docs.example.test/api/page-${index}`,
      status: index === 0 ? "failed" : "indexed",
      text: `GET /things/${index} returns a thing.`,
    });
    await db.orm.public.McpDocsChunk.create({ crawlId: crawl.id, pageId: page.id, ord: 0, text: "chunk", terms: new Uint8Array([1, 2, 3]) });
  }
  return crawl;
}

function failedInventory() {
  return {
    operations: [
      {
        id: "op1",
        method: "GET",
        path: "/things",
        title: "List things",
        sources: [],
        status: "failed",
        tool: "",
        code: "budget",
        reason: "",
        attempts: 0,
      },
    ],
    emptyPages: [],
    basePath: "",
    specs: [],
  };
}

async function build(userId: string, crawlId: string, input: { status?: string; finished?: number | null; serverId?: string | null }) {
  const finishedAt = input.finished === null || input.finished === undefined ? null : daysAgo(input.finished);
  const created = await db.orm.public.McpDocsBuild.create({
    crawlId,
    createdById: userId,
    serverId: input.serverId ?? null,
    status: input.status ?? "done",
    input: { template: "full", instruction: "Build every operation.", address: "" },
    progress: { phase: "done", done: 1, total: 1, chunks: 1, discoverQueue: [], discovered: 0, attempts: 0 },
    inventory: JSON.parse(JSON.stringify(failedInventory())),
    finishedAt,
  });
  await db.orm.public.McpDocsBuild.where({ id: created.id }).updateAndCount({ updatedAt: finishedAt ?? daysAgo(90) });
  return created;
}

async function hostedServer() {
  const server = await db.orm.public.McpServer.create({
    name: uniqueName("docs").slice(0, 40),
    url: "https://api.example.test",
    kind: "hosted",
    spec: { tools: [] },
    tools: [],
  });
  serverIds.push(server.id);
  return server;
}

async function rowsOf(crawlId: string) {
  const [pages, chunks] = await Promise.all([
    db.orm.public.McpDocsPage.where({ crawlId }).aggregate((aggregate) => ({ count: aggregate.count() })),
    db.orm.public.McpDocsChunk.where({ crawlId }).aggregate((aggregate) => ({ count: aggregate.count() })),
  ]);
  return Number(pages.count) + Number(chunks.count);
}

test("retention removes expired crawled pages in batches and keeps running crawls, open builds, recent builds, and each server's latest build", async () => {
  const user = await data.user({ isOwner: true });
  const session = sessionOf(user, { owner: true });
  const server = await hostedServer();

  const running = await crawlWithPages(user.id, { status: "running", finished: undefined, lease: new Date(NOW.getTime() + 60_000) });
  const openBuild = await crawlWithPages(user.id, { finished: 60 });
  await build(user.id, openBuild.id, { status: "drafting", finished: null });
  const recentBuild = await crawlWithPages(user.id, { finished: 60 });
  await build(user.id, recentBuild.id, { finished: 5 });
  const olderForServer = await crawlWithPages(user.id, { finished: 80, serverId: server.id });
  await build(user.id, olderForServer.id, { finished: 79, serverId: server.id });
  const latestForServer = await crawlWithPages(user.id, { finished: 70, serverId: server.id });
  await build(user.id, latestForServer.id, { finished: 69, serverId: server.id });
  const expired = await crawlWithPages(user.id, { finished: 45, pages: 5 });
  const expiredBuild = await build(user.id, expired.id, { finished: 44 });
  const leased = await crawlWithPages(user.id, { finished: 50, lease: new Date(NOW.getTime() + 60_000) });
  const fresh = await crawlWithPages(user.id, { finished: 3 });

  const kept = await protectedDocsCrawls(daysAgo(30));
  assert.ok(kept.has(openBuild.id) && kept.has(recentBuild.id) && kept.has(latestForServer.id));
  assert.equal(kept.has(olderForServer.id), false);
  assert.equal(kept.has(expired.id), false);

  assert.deepEqual(await purgeExpiredDocs(0, NOW), { crawls: 0, rows: 0, more: false });
  assert.equal(await rowsOf(expired.id), 10);

  let tick = 0;
  const partial = await purgeExpiredDocs(30, NOW, { batch: 2, budgetMs: 3, clock: () => tick++ });
  assert.deepEqual([partial.crawls, partial.more], [0, true]);
  const started = await db.orm.public.McpDocsCrawl.where({ id: olderForServer.id }).firstOrThrow();
  assert.deepEqual([started.leaseUntil, started.leaseToken], [null, ""]);
  assert.equal((started.stats as { purgedAt?: string }).purgedAt, NOW.toISOString());
  assert.ok((await rowsOf(olderForServer.id)) < 4);

  const result = await purgeExpiredDocs(30, NOW, { batch: 3 });
  assert.equal(result.more, false);
  assert.equal(await rowsOf(expired.id), 0);
  assert.equal(await rowsOf(olderForServer.id), 0);
  for (const crawl of [running, openBuild, recentBuild, latestForServer, leased, fresh]) assert.equal(await rowsOf(crawl.id), 4, crawl.id);

  const tombstone = await db.orm.public.McpDocsCrawl.where({ id: expired.id }).firstOrThrow();
  assert.equal(tombstone.status, "done");
  assert.equal((tombstone.stats as { purgedAt?: string }).purgedAt, NOW.toISOString());
  assert.equal(tombstone.leaseToken, "");
  assert.ok(await db.orm.public.McpDocsBuild.where({ id: expiredBuild.id }).first());

  const view = await runAsPrincipal(session, () => loadMcpBuild({ id: expiredBuild.id }));
  assert.equal(view.build.docsStored, false);
  assert.equal(view.build.crawl?.purgedAt, NOW.toISOString());
  assert.equal(view.build.crawl?.stats.indexed, 5);
  assert.equal(view.build.coverage?.failed, 1);
  assert.deepEqual(view.build.failures, []);
  await assert.rejects(
    runAsPrincipal(session, () => retryMcpBuildOperations({ id: expiredBuild.id })),
    /MCP_DOCS_PURGED/,
  );
  await assert.rejects(
    runAsPrincipal(session, () => retryMcpBuildPages({ id: expiredBuild.id })),
    /MCP_DOCS_PURGED/,
  );

  assert.deepEqual(await purgeExpiredDocs(30, NOW), { crawls: 0, rows: 0, more: false });

  await db.orm.public.McpDocsCrawl.where({ id: latestForServer.id }).updateAndCount({
    stats: { ...emptyDocsStats(), purgedAt: NOW.toISOString() },
  });
  await db.orm.public.McpDocsCrawl.where({ id: olderForServer.id }).updateAndCount({
    stats: { ...emptyDocsStats(), purgedAt: NOW.toISOString() },
  });
  await assert.rejects(
    runAsPrincipal(session, () => reuseMcpBuildDocs({ serverId: server.id, template: "full", instruction: "Build every operation." })),
    /MCP_DOCS_PURGED/,
  );
});
