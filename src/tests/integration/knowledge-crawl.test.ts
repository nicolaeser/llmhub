import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createCrawlSource, previewCrawlSource, updateCrawlSource } from "@/lib/rag/crawl/console";
import { runCrawl } from "@/lib/rag/crawl/runner";
import { knownSourceDocuments, removeSourceDocuments, upsertSourceDocument } from "@/lib/rag/documents";
import type { CrawlDeps, CrawlTransport } from "@/types/knowledge-crawl";
import type { KnowledgeSourceRow, SourceRunContext } from "@/types/knowledge";
import { closeDatabase } from "./support/database";
import { TestData, sessionOf } from "./support/fixtures";

const data = new TestData();

afterAll(async () => {
  for (let tries = 0; tries < 50; tries += 1) {
    const busy =
      (
        await db.orm.public.KnowledgeSource.where({ kind: "crawl" })
          .where((source, { fns }) => fns.and(source.status.in(["queued", "running"]), source.name.neq("docs")))
          .aggregate((aggregate) => ({ rows: aggregate.count() }))
      ).rows +
      (
        await db.orm.public.VectorStoreFile.where({ status: "in_progress", origin: "url" }).aggregate((aggregate) => ({
          rows: aggregate.count(),
        }))
      ).rows;
    if (!busy) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  await data.cleanup();
  await closeDatabase();
});

async function store(orgId: string) {
  return db.orm.public.VectorStore.create({ id: `vs_${randomUUID()}`, orgId, embeddingModel: "embed-test", name: "kb" });
}

const config = (url: string) => ({ mode: "site", url, maxUrls: 50, include: [{ type: "glob", value: "/docs/*" }] });

test("crawl sources are created and edited only inside the caller's company and with knowledge:manage", async () => {
  const company = await data.org();
  const other = await data.org();
  const own = await store(company.id);
  const foreign = await store(other.id);
  const otherFolder = await db.orm.public.KnowledgeFolder.create({ storeId: foreign.id, name: "elsewhere" });
  const manager = sessionOf(await data.user({ orgId: company.id }), { permissions: [PERMISSIONS.KNOWLEDGE_MANAGE] });
  const reader = sessionOf(await data.user({ orgId: company.id }), { permissions: [PERMISSIONS.KNOWLEDGE_READ] });
  const outsider = sessionOf(await data.user({ orgId: other.id }), { permissions: [PERMISSIONS.KNOWLEDGE_MANAGE] });

  const created = await runAsPrincipal(manager, () =>
    createCrawlSource({ storeId: own.id, config: config("docs.example.invalid/docs/"), schedule: "weekly", autoRemove: true }),
  );
  assert.equal(created.kind, "crawl");
  assert.equal(created.storeId, own.id);
  assert.equal(created.name, "docs.example.invalid/docs");
  assert.equal(created.config.url, "https://docs.example.invalid/docs/");
  assert.equal(created.schedule, "weekly");
  assert.equal(created.autoRemove, true);
  const audit = await db.orm.public.GatewayAuditLog.where({ action: "knowledge_source.create", objectId: created.id }).first();
  assert.ok(audit);
  assert.equal(audit.actor, manager.user.id);

  await assert.rejects(
    runAsPrincipal(manager, () => createCrawlSource({ storeId: foreign.id, config: config("https://docs.example.invalid/") })),
    /NOT_FOUND/,
  );
  await assert.rejects(
    runAsPrincipal(manager, () =>
      createCrawlSource({ storeId: own.id, folderId: otherFolder.id, config: config("https://docs.example.invalid/") }),
    ),
    /FOLDER_NOT_FOUND/,
  );
  await assert.rejects(
    runAsPrincipal(reader, () => createCrawlSource({ storeId: own.id, config: config("https://docs.example.invalid/") })),
    /Forbidden|FORBIDDEN/,
  );
  await assert.rejects(
    runAsPrincipal(outsider, () => updateCrawlSource({ id: created.id, config: config("https://docs.example.invalid/") })),
    /NOT_FOUND/,
  );
  await assert.rejects(
    runAsPrincipal(outsider, () => previewCrawlSource({ storeId: own.id, mode: "single", url: "https://docs.example.invalid/" })),
    /NOT_FOUND/,
  );

  const updated = await runAsPrincipal(manager, () =>
    updateCrawlSource({
      id: created.id,
      name: "Docs",
      config: { ...config("https://docs.example.invalid/docs/"), mode: "sitemap", maxUrls: 10_000 },
      schedule: "manual",
      autoDiscover: false,
    }),
  );
  assert.equal(updated.name, "Docs");
  assert.equal(updated.config.mode, "sitemap");
  assert.equal(updated.config.maxUrls, 10_000);
  assert.equal(updated.schedule, "manual");
  assert.equal(updated.autoDiscover, false);
  assert.ok(await db.orm.public.GatewayAuditLog.where({ action: "knowledge_source.update", objectId: created.id }).first());
});

test("crawl source input is validated before anything is stored or fetched", async () => {
  const company = await data.org();
  const own = await store(company.id);
  const manager = sessionOf(await data.user({ orgId: company.id }), { permissions: [PERMISSIONS.KNOWLEDGE_MANAGE] });
  const create = (raw: unknown) => runAsPrincipal(manager, () => createCrawlSource(raw));
  await assert.rejects(create({ storeId: own.id, config: config("not a url at all") }), /CRAWL_URL_INVALID/);
  await assert.rejects(create({ storeId: own.id, config: config("ftp://example.invalid/") }), /CRAWL_URL_INVALID/);
  await assert.rejects(create({ storeId: own.id, config: config("http://10.1.2.3/docs") }), /CRAWL_URL_BLOCKED/);
  await assert.rejects(create({ storeId: own.id, config: config("http://169.254.169.254/latest") }), /CRAWL_URL_BLOCKED/);
  await assert.rejects(create({ storeId: own.id, config: config("http://localhost:3000/") }), /CRAWL_URL_BLOCKED/);
  await assert.rejects(create({ storeId: own.id, config: { ...config("https://example.invalid/"), maxUrls: 10_001 } }), /VALIDATION/);
  await assert.rejects(
    create({ storeId: own.id, config: { ...config("https://example.invalid/"), exclude: [{ type: "regex", value: "(?=a)" }] } }),
    /VALIDATION/,
  );
  await assert.rejects(
    runAsPrincipal(manager, () => previewCrawlSource({ storeId: own.id, mode: "site", url: "http://192.168.1.1/" })),
    /CRAWL_URL_BLOCKED/,
  );
  assert.equal((await db.orm.public.KnowledgeSource.where({ storeId: own.id }).aggregate((aggregate) => ({ rows: aggregate.count() }))).rows, 0);
});

test("a crawl run stores pages as url documents of its source and removes them through the document service", async () => {
  const company = await data.org();
  const own = await store(company.id);
  const user = await data.user({ orgId: company.id });
  const source = await db.orm.public.KnowledgeSource.create({
    storeId: own.id,
    kind: "crawl",
    name: "docs",
    config: { mode: "single", url: "https://docs.example.com/start" },
    autoRemove: true,
    createdBy: user.id,
    status: "running",
  });
  let status = 200;
  const transport: CrawlTransport = async (request) => {
    const body =
      request.url.endsWith("/start") && status === 200
        ? "<html><head><title>Start here</title></head><body><main><h1>Start</h1><p>Welcome.</p></main></body></html>"
        : "";
    return {
      url: request.url,
      status: request.url.endsWith("/start") ? status : 404,
      headers: new Headers({ "content-type": "text/html", etag: '"e1"' }),
      bytes: new Uint8Array(Buffer.from(body)),
      redirected: false,
    };
  };
  const deps: CrawlDeps = { transport, now: Date.now, sleep: async () => {}, minIntervalMs: 0 };
  const context = (row: KnowledgeSourceRow): SourceRunContext => ({
    source: row,
    store: own,
    signal: new AbortController().signal,
    heartbeat: async () => true,
    upsert: (document) => upsertSourceDocument(own, row, document),
    known: () => knownSourceDocuments(row.id),
    remove: (externalIds) => removeSourceDocuments(own.id, row.id, externalIds),
    saveCursor: async () => {},
  });
  const first = await runCrawl(context(source), deps);
  assert.equal(first.stats.added, 1);
  const file = await db.orm.public.VectorStoreFile.where({ storeId: own.id, sourceId: source.id }).first();
  assert.ok(file);
  assert.equal(file.origin, "url");
  assert.equal(file.externalId, "https://docs.example.com/start");
  assert.equal(file.title, "Start here");
  assert.equal(file.remoteVersion, '"e1"\n');
  const object = await db.orm.public.StoredObject.where({ id: file.fileId }).select("filename", "contentType").first();
  assert.deepEqual(object, { filename: "start.md", contentType: "text/markdown" });

  status = 404;
  const gone = await runCrawl(context(source), deps);
  assert.equal(gone.stats.removed, 1);
  assert.equal(
    (await db.orm.public.VectorStoreFile.where({ storeId: own.id, sourceId: source.id }).aggregate((aggregate) => ({ rows: aggregate.count() })))
      .rows,
    0,
  );
});
