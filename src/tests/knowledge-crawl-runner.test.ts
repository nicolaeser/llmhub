import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { test, afterAll } from "bun:test";
import { checkCrawlUrl, crawlTransport } from "@/lib/rag/crawl/fetch";
import { RUN_BUDGET_MS, runCrawl } from "@/lib/rag/crawl/runner";
import type { JsonValue } from "@/lib/db/types";
import type { CrawlDeps, CrawlFetched, CrawlRequest, CrawlTransport } from "@/types/knowledge-crawl";
import type { KnowledgeSourceRow, SourceDocumentInput, SourceRunContext } from "@/types/knowledge";
import type { VectorStoreRow } from "@/types/rag";

type Answer = { status?: number; headers?: Record<string, string>; body?: string | Uint8Array };
type Site = Record<string, Answer | ((request: CrawlRequest) => Answer)>;
type StoredDoc = {
  fileId: string;
  remoteVersion: string;
  contentHash: string;
  filename: string;
  title: string;
  contentType: string;
  text: string;
};

const HTML = { "content-type": "text/html; charset=utf-8" };

function page(title: string, body: string, head = ""): Answer {
  return { headers: HTML, body: `<!doctype html><html><head><title>${title}</title>${head}</head><body><main>${body}</main></body></html>` };
}

function fakeWeb(site: Site) {
  const clock = { now: 1_000_000 };
  const requests: CrawlRequest[] = [];
  const transport: CrawlTransport = async (request) => {
    requests.push(request);
    const entry = site[request.url];
    const answer = typeof entry === "function" ? entry(request) : (entry ?? { status: 404, body: "" });
    const body = typeof answer.body === "string" ? new Uint8Array(Buffer.from(answer.body)) : (answer.body ?? new Uint8Array());
    if (body.byteLength > request.maxBytes) throw new Error("CRAWL_TOO_LARGE");
    const status = answer.status ?? 200;
    const fetched: CrawlFetched = {
      url: request.url,
      status,
      headers: new Headers(answer.headers ?? {}),
      bytes: status >= 200 && status < 300 ? body : new Uint8Array(),
      redirected: false,
    };
    return fetched;
  };
  const deps: CrawlDeps = {
    transport,
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
    minIntervalMs: 0,
  };
  return { deps, requests, clock, fetched: (url: string) => requests.filter((request) => request.url === url).length };
}

function fakeContext(input: {
  config: Record<string, unknown>;
  docs?: Map<string, StoredDoc>;
  cursor?: JsonValue;
  autoRemove?: boolean;
  autoDiscover?: boolean;
  lastSuccessAt?: Date | null;
  heartbeat?: () => boolean;
  upsert?: (doc: SourceDocumentInput) => void;
  signal?: AbortSignal;
}) {
  const docs = input.docs ?? new Map<string, StoredDoc>();
  const saved: JsonValue[] = [];
  let ids = docs.size;
  const source = {
    id: "source-1",
    storeId: "store-1",
    kind: "crawl",
    folderId: null,
    createdBy: "user-1",
    config: input.config,
    cursor: input.cursor ?? {},
    autoRemove: input.autoRemove ?? false,
    autoDiscover: input.autoDiscover ?? true,
    lastSuccessAt: input.lastSuccessAt ?? null,
  } as unknown as KnowledgeSourceRow;
  const ctx: SourceRunContext = {
    source,
    store: { id: "store-1" } as VectorStoreRow,
    signal: input.signal ?? new AbortController().signal,
    heartbeat: async () => input.heartbeat?.() ?? true,
    upsert: async (doc) => {
      input.upsert?.(doc);
      const contentHash = createHash("sha256").update(doc.payload).digest("hex");
      const existing = docs.get(doc.externalId);
      const stored: StoredDoc = {
        fileId: existing && existing.contentHash === contentHash ? existing.fileId : `file-${(ids += 1)}`,
        remoteVersion: doc.remoteVersion,
        contentHash,
        filename: doc.filename,
        title: doc.title,
        contentType: doc.contentType,
        text: Buffer.from(doc.payload).toString("utf8"),
      };
      docs.set(doc.externalId, stored);
      if (!existing) return "added";
      return existing.contentHash === contentHash ? "unchanged" : "updated";
    },
    known: async () =>
      new Map([...docs].map(([id, doc]) => [id, { fileId: doc.fileId, remoteVersion: doc.remoteVersion, contentHash: doc.contentHash }])),
    remove: async (externalIds) => externalIds.filter((id) => docs.delete(id)).length,
    saveCursor: async (cursor) => {
      saved.push(cursor);
    },
  };
  return { ctx, docs, saved };
}

const servers: Server[] = [];

afterAll(() => {
  for (const server of servers) server.close();
});

test("a single URL is added, refreshed with ETag and content hash, and removed after a 404 only with auto remove", async () => {
  let version = 1;
  const site: Site = {
    "https://example.com/robots.txt": { status: 404 },
    "https://example.com/guide": (request) => {
      if (request.headers["If-None-Match"] === `"v${version}"`) return { status: 304 };
      return { ...page(`Guide v${version}`, `<h1>Guide</h1><p>Version ${version} text.</p>`), headers: { ...HTML, etag: `"v${version}"` } };
    },
  };
  const web = fakeWeb(site);
  const config = { mode: "single", url: "https://example.com/guide" };
  const { ctx, docs } = fakeContext({ config, autoRemove: true });
  const first = await runCrawl(ctx, web.deps);
  assert.equal(first.more, false);
  assert.equal(first.stats.added, 1);
  const stored = docs.get("https://example.com/guide")!;
  assert.equal(stored.contentType, "text/markdown");
  assert.equal(stored.filename, "guide.md");
  assert.equal(stored.title, "Guide v1");
  assert.match(stored.text, /^# Guide v1\n\n# Guide\n\nVersion 1 text\.\n$/);
  assert.equal(stored.remoteVersion, `"v1"\n`);
  assert.equal(web.requests[0]!.headers["User-Agent"]!.startsWith("LLMHubBot/"), true);

  const second = await runCrawl(ctx, web.deps);
  assert.equal(second.stats.unchanged, 1);
  assert.equal(web.requests.at(-1)!.headers["If-None-Match"], `"v1"`);

  version = 2;
  const third = await runCrawl(ctx, web.deps);
  assert.equal(third.stats.updated, 1);
  assert.equal(docs.get("https://example.com/guide")!.title, "Guide v2");

  site["https://example.com/guide"] = { status: 404 };
  const gone = await runCrawl(ctx, web.deps);
  assert.equal(gone.stats.removed, 1);
  assert.equal(docs.size, 0);
});

test("transient errors never remove documents and a page without ETag stays unchanged by its content hash", async () => {
  const site: Site = {
    "https://example.com/robots.txt": { status: 404 },
    "https://example.com/faq": page("FAQ", "<p>Answers</p>"),
  };
  const web = fakeWeb(site);
  const { ctx, docs } = fakeContext({ config: { mode: "single", url: "https://example.com/faq" }, autoRemove: true });
  await runCrawl(ctx, web.deps);
  const again = await runCrawl(ctx, web.deps);
  assert.equal(again.stats.unchanged, 1);
  assert.equal(web.requests.at(-1)!.headers["If-None-Match"], undefined);
  site["https://example.com/faq"] = { status: 503 };
  await assert.rejects(runCrawl(ctx, web.deps), /CRAWL_START_FAILED/);
  assert.equal(docs.size, 1);
  assert.equal(web.fetched("https://example.com/faq"), 2 + 3);
});

test("429 and Retry-After are honored with backoff before the page is fetched", async () => {
  let calls = 0;
  const web = fakeWeb({
    "https://example.com/robots.txt": { status: 404 },
    "https://example.com/busy": () => {
      calls += 1;
      return calls === 1 ? { status: 429, headers: { "retry-after": "7" } } : page("Busy", "<p>Finally</p>");
    },
  });
  const { ctx, docs } = fakeContext({ config: { mode: "single", url: "https://example.com/busy" } });
  const startedAt = web.clock.now;
  const result = await runCrawl(ctx, web.deps);
  assert.equal(result.stats.added, 1);
  assert.equal(docs.size, 1);
  assert.ok(web.clock.now - startedAt >= 7000);
});

test("a whole-site crawl follows links in scope and honors robots, nofollow, noindex, canonicals, depth, and dedupe", async () => {
  const web = fakeWeb({
    "https://example.com/robots.txt": { headers: { "content-type": "text/plain" }, body: "User-agent: *\nDisallow: /private\nCrawl-delay: 3\n" },
    "https://example.com/": page(
      "Home",
      `<p>Welcome to the docs home page.</p>
<a href="/a">A</a> <a href="/b#section">B</a> <a href="/private/x">P</a> <a href="https://docs.example.com/sub">Sub</a>
<a href="https://other.example.org/x">Other</a> <a href="/style.css">css</a> <a href="/logout">Out</a>
<a href="/hidden" rel="nofollow">H</a> <a href="/noindex">N</a> <a href="/copy">Copy</a> <a href="/alias">Alias</a>
<a href="/manual.pdf">Manual</a> <a href="/login-only">Members</a> <a href="/gone">Gone</a>`,
    ),
    "https://example.com/a": page("A", `<p>Page A content.</p><a href="/deep/1">deeper</a>`),
    "https://example.com/b": page("B", "<p>Page B content.</p>"),
    "https://example.com/copy": page("B", "<p>Page B content.</p>"),
    "https://example.com/deep/1": page("Deep 1", `<p>Deep one.</p><a href="/deep/2">deeper</a>`),
    "https://example.com/deep/2": page("Deep 2", "<p>Deep two.</p>"),
    "https://example.com/noindex": page("No index", "<p>Hidden from indexes.</p>", `<meta name="robots" content="noindex">`),
    "https://example.com/alias": page("Alias", "<p>Alias body.</p>", `<link rel="canonical" href="https://example.com/canonical">`),
    "https://example.com/canonical": page("Canonical", "<p>Canonical body.</p>"),
    "https://example.com/manual.pdf": { headers: { "content-type": "application/pdf" }, body: "%PDF-1.7 manual" },
    "https://example.com/login-only": {
      headers: HTML,
      body: `<html><head><title>Sign in</title></head><body><form><input type="password"></form></body></html>`,
    },
    "https://example.com/gone": { status: 410 },
  });
  const { ctx, docs } = fakeContext({ config: { mode: "site", url: "https://example.com/", maxDepth: 2 } });
  const startedAt = web.clock.now;
  const result = await runCrawl(ctx, web.deps);
  assert.equal(result.more, false);
  assert.deepEqual([...docs.keys()].sort(), [
    "https://example.com/",
    "https://example.com/a",
    "https://example.com/b",
    "https://example.com/canonical",
    "https://example.com/deep/1",
    "https://example.com/manual.pdf",
  ]);
  assert.equal(docs.get("https://example.com/manual.pdf")!.contentType, "application/pdf");
  assert.equal(docs.get("https://example.com/manual.pdf")!.filename, "manual.pdf");
  for (const never of [
    "https://example.com/private/x",
    "https://docs.example.com/sub",
    "https://other.example.org/x",
    "https://example.com/style.css",
    "https://example.com/logout",
    "https://example.com/hidden",
    "https://example.com/deep/2",
  ]) {
    assert.equal(web.fetched(never), 0, never);
  }
  assert.equal(result.stats.added, 6);
  assert.ok((result.stats.skipped ?? 0) >= 4);
  const pageRequests = web.requests.filter((request) => !request.url.endsWith("/robots.txt")).length;
  assert.ok(web.clock.now - startedAt >= (pageRequests - 1) * 3000);
});

test("subdomains, include and exclude patterns, and maxUrls shape a site crawl", async () => {
  const web = fakeWeb({
    "https://example.com/robots.txt": { status: 404 },
    "https://docs.example.com/robots.txt": { status: 404 },
    "https://example.com/": page(
      "Home",
      `<p>Home</p><a href="https://docs.example.com/guide">G</a><a href="/blog/1">1</a><a href="/blog/2">2</a><a href="/blog/draft-3">3</a><a href="/shop">S</a>`,
    ),
    "https://docs.example.com/guide": page("Guide", "<p>Guide</p>"),
    "https://example.com/blog/1": page("Post 1", "<p>One</p>"),
    "https://example.com/blog/2": page("Post 2", "<p>Two</p>"),
  });
  const config = {
    mode: "site",
    url: "https://example.com/",
    includeSubdomains: true,
    include: [
      { type: "glob", value: "/blog/*" },
      { type: "regex", value: "^https://docs\\.example\\.com/" },
    ],
    exclude: [{ type: "glob", value: "*draft*" }],
  };
  const { ctx, docs } = fakeContext({ config });
  await runCrawl(ctx, web.deps);
  assert.deepEqual([...docs.keys()].sort(), ["https://docs.example.com/guide", "https://example.com/blog/1", "https://example.com/blog/2"]);
  assert.equal(web.fetched("https://example.com/shop"), 0);
  assert.equal(web.fetched("https://example.com/blog/draft-3"), 0);

  const capped = fakeContext({ config: { ...config, maxUrls: 2 }, autoRemove: true });
  const result = await runCrawl(capped.ctx, web.deps);
  assert.equal(result.more, false);
  assert.equal(capped.docs.size, 1);
});

test("sitemap mode discovers the sitemap from robots.txt, reads gzip indexes, and applies auto discover and auto remove", async () => {
  const urlset = (paths: string[]) =>
    `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths.map((path) => `<url><loc>https://example.com${path}</loc></url>`).join("")}</urlset>`;
  let listed = ["/p/1", "/p/2", "/other/9"];
  const site: Site = {
    "https://example.com/robots.txt": {
      headers: { "content-type": "text/plain" },
      body: "User-agent: *\nAllow: /\nSitemap: https://example.com/index.xml\n",
    },
    "https://example.com/": page("Home", "<p>Home</p>"),
    "https://example.com/index.xml": {
      headers: { "content-type": "application/xml" },
      body: `<sitemapindex><sitemap><loc>https://example.com/pages.xml.gz</loc></sitemap><sitemap><loc>https://evil.example.net/x.xml</loc></sitemap></sitemapindex>`,
    },
    "https://example.com/pages.xml.gz": () => ({
      headers: { "content-type": "application/x-gzip" },
      body: new Uint8Array(gzipSync(urlset(listed))),
    }),
    "https://example.com/p/1": page("P1", "<p>One</p>"),
    "https://example.com/p/2": page("P2", "<p>Two</p>"),
    "https://example.com/p/3": page("P3", "<p>Three</p>"),
    "https://example.com/other/9": page("O9", "<p>Nine</p>"),
  };
  const web = fakeWeb(site);
  const config = { mode: "sitemap", url: "https://example.com/", include: [{ type: "glob", value: "/p/*" }] };
  const discovering = fakeContext({ config, autoRemove: true, autoDiscover: false });
  const first = await runCrawl(discovering.ctx, web.deps);
  assert.equal(first.stats.added, 2);
  assert.deepEqual([...discovering.docs.keys()].sort(), ["https://example.com/p/1", "https://example.com/p/2"]);
  assert.equal(web.fetched("https://evil.example.net/x.xml"), 0);
  assert.equal(web.fetched("https://example.com/other/9"), 0);

  listed = ["/p/2", "/p/3"];
  const refreshOnly = fakeContext({ config, docs: discovering.docs, autoRemove: true, autoDiscover: false, lastSuccessAt: new Date() });
  const second = await runCrawl(refreshOnly.ctx, web.deps);
  assert.equal(second.stats.unchanged, 1);
  assert.equal(second.stats.removed, 1);
  assert.deepEqual([...refreshOnly.docs.keys()], ["https://example.com/p/2"]);
  assert.equal(web.fetched("https://example.com/p/3"), 0);

  const discover = fakeContext({ config, docs: refreshOnly.docs, autoRemove: false, autoDiscover: true, lastSuccessAt: new Date() });
  const third = await runCrawl(discover.ctx, web.deps);
  assert.equal(third.stats.added, 1);
  assert.deepEqual([...discover.docs.keys()].sort(), ["https://example.com/p/2", "https://example.com/p/3"]);

  site["https://example.com/pages.xml.gz"] = { status: 503 };
  site["https://example.com/index.xml"] = { status: 503 };
  const failing = fakeContext({ config, docs: discover.docs, autoRemove: true, lastSuccessAt: new Date() });
  await assert.rejects(runCrawl(failing.ctx, web.deps), /CRAWL_SITEMAP_FAILED/);
  assert.equal(failing.docs.size, 2);
});

test("a site crawl removes pages it can no longer reach only after a complete healthy run", async () => {
  const site: Site = {
    "https://example.com/robots.txt": { status: 404 },
    "https://example.com/": page("Home", `<p>Home</p><a href="/a">A</a><a href="/b">B</a>`),
    "https://example.com/a": page("A", "<p>A</p>"),
    "https://example.com/b": page("B", "<p>B</p>"),
  };
  const web = fakeWeb(site);
  const config = { mode: "site", url: "https://example.com/" };
  const first = fakeContext({ config, autoRemove: true });
  await runCrawl(first.ctx, web.deps);
  assert.equal(first.docs.size, 3);

  site["https://example.com/"] = page("Home", `<p>Home</p><a href="/a">A</a>`);
  const capped = fakeContext({ config: { ...config, maxUrls: 1 }, docs: first.docs, autoRemove: true, lastSuccessAt: new Date() });
  await runCrawl(capped.ctx, web.deps);
  assert.equal(capped.docs.size, 3);

  const full = fakeContext({ config, docs: capped.docs, autoRemove: true, lastSuccessAt: new Date() });
  const result = await runCrawl(full.ctx, web.deps);
  assert.equal(result.stats.removed, 1);
  assert.deepEqual([...full.docs.keys()].sort(), ["https://example.com/", "https://example.com/a"]);

  site["https://example.com/"] = { status: 500 };
  const down = fakeContext({ config, docs: full.docs, autoRemove: true, lastSuccessAt: new Date() });
  await assert.rejects(runCrawl(down.ctx, web.deps), /CRAWL_START_FAILED/);
  assert.equal(down.docs.size, 2);
});

test("long crawls checkpoint the frontier in the cursor and resume where they stopped", async () => {
  const links = Array.from({ length: 12 }, (_, index) => `<a href="/p/${index}">${index}</a>`).join("");
  const site: Site = { "https://example.com/robots.txt": { status: 404 }, "https://example.com/": page("Home", `<p>Home</p>${links}`) };
  for (let index = 0; index < 12; index += 1) site[`https://example.com/p/${index}`] = page(`P${index}`, `<p>Page ${index}</p>`);
  const web = fakeWeb(site);
  web.deps.minIntervalMs = RUN_BUDGET_MS / 5;
  const config = { mode: "site", url: "https://example.com/" };
  const { ctx, docs } = fakeContext({ config, autoRemove: true });
  const first = await runCrawl(ctx, web.deps);
  assert.equal(first.more, true);
  assert.ok(docs.size > 0 && docs.size < 13);
  const cursor = first.cursor as Record<string, unknown>;
  assert.equal(typeof cursor.queue, "string");
  assert.ok(JSON.stringify(cursor).length < 4000);
  let rounds = 1;
  let result = first;
  while (result.more) {
    const next = fakeContext({ config, docs, cursor: result.cursor as JsonValue, autoRemove: true });
    result = await runCrawl(next.ctx, web.deps);
    rounds += 1;
    assert.ok(rounds < 10);
  }
  assert.equal(docs.size, 13);
  for (const url of Object.keys(site)) if (!url.endsWith("robots.txt")) assert.equal(web.fetched(url), 1, url);
  assert.equal((result.cursor as Record<string, unknown>).done, true);
});

test("the frontier of 10,000 URLs fits in a compact cursor", async () => {
  const links = Array.from({ length: 10_000 }, (_, index) => `<a href="/articles/2026/some-long-article-slug-${index}">x</a>`).join("");
  const web = fakeWeb({ "https://example.com/robots.txt": { status: 404 }, "https://example.com/": page("Home", `<p>Home</p>${links}`) });
  let beats = 0;
  const { ctx } = fakeContext({ config: { mode: "site", url: "https://example.com/", maxUrls: 10_000 }, heartbeat: () => (beats += 1) < 2 });
  web.deps.now = (() => {
    let calls = 0;
    return () => (calls += 1) * 30_000;
  })();
  const result = await runCrawl(ctx, web.deps);
  assert.equal(result.more, true);
  const size = JSON.stringify(result.cursor).length;
  assert.ok(size < 400_000, `cursor is ${size} bytes`);
});

test("a refused heartbeat or an aborted signal stops the run and asks to continue", async () => {
  const links = Array.from({ length: 5 }, (_, index) => `<a href="/p/${index}">${index}</a>`).join("");
  const site: Site = { "https://example.com/robots.txt": { status: 404 }, "https://example.com/": page("Home", `<p>Home</p>${links}`) };
  for (let index = 0; index < 5; index += 1) site[`https://example.com/p/${index}`] = page(`P${index}`, `<p>${index}</p>`);
  const web = fakeWeb(site);
  web.deps.minIntervalMs = 30_000;
  const lease = fakeContext({ config: { mode: "site", url: "https://example.com/" }, heartbeat: () => false });
  const stopped = await runCrawl(lease.ctx, web.deps);
  assert.equal(stopped.more, true);
  assert.ok(lease.docs.size < 6);

  const controller = new AbortController();
  const aborted = fakeContext({
    config: { mode: "site", url: "https://example.com/" },
    signal: controller.signal,
    upsert: () => controller.abort(),
  });
  const result = await runCrawl(aborted.ctx, fakeWeb(site).deps);
  assert.equal(result.more, true);
  assert.equal(aborted.docs.size, 1);
});

test("a full storage limit stops the run, keeps the progress, and surfaces the error", async () => {
  const web = fakeWeb({
    "https://example.com/robots.txt": { status: 404 },
    "https://example.com/": page("Home", `<p>Home</p><a href="/a">A</a>`),
    "https://example.com/a": page("A", "<p>A</p>"),
  });
  const { ctx, saved } = fakeContext({
    config: { mode: "site", url: "https://example.com/" },
    upsert: () => {
      throw new Error("STORAGE_LIMIT_REACHED");
    },
  });
  await assert.rejects(runCrawl(ctx, web.deps), /STORAGE_LIMIT_REACHED/);
  assert.equal(saved.length, 1);
});

test("robots.txt that disallows the start page fails the run with a clear code", async () => {
  const web = fakeWeb({
    "https://example.com/robots.txt": { headers: { "content-type": "text/plain" }, body: "User-agent: LLMHubBot\nDisallow: /\n" },
  });
  const { ctx } = fakeContext({ config: { mode: "site", url: "https://example.com/" } });
  await assert.rejects(runCrawl(ctx, web.deps), /CRAWL_ROBOTS_DISALLOWED/);
  assert.equal(web.fetched("https://example.com/"), 0);
  const ignoring = fakeContext({ config: { mode: "site", url: "https://example.com/", respectRobots: false } });
  await assert.rejects(runCrawl(ignoring.ctx, web.deps), /CRAWL_START_FAILED/);
  assert.equal(web.fetched("https://example.com/"), 1);
});

test("the crawl transport only reaches public http and https addresses, also after redirects", async () => {
  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body>internal</body></html>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  const signal = new AbortController().signal;
  const fetchOnce = (url: string) => crawlTransport({ url, headers: {}, signal, maxBytes: 1000 });
  await assert.rejects(fetchOnce(`http://127.0.0.1:${port}/`), /CRAWL_URL_BLOCKED/);
  await assert.rejects(fetchOnce("http://10.0.0.8/"), /CRAWL_URL_BLOCKED/);
  await assert.rejects(fetchOnce("http://169.254.169.254/latest/meta-data/"), /CRAWL_URL_BLOCKED/);
  await assert.rejects(fetchOnce("http://[::1]/"), /CRAWL_URL_BLOCKED/);
  await assert.rejects(fetchOnce("http://localhost/"), /CRAWL_URL_BLOCKED/);
  await assert.rejects(fetchOnce("ftp://example.com/file"), /CRAWL_URL_INVALID/);
  await assert.rejects(fetchOnce("https://user:secret@example.com/"), /CRAWL_URL_INVALID/);
  const allowed = checkCrawlUrl("http://example.com/x#y");
  assert.equal(allowed.ok && allowed.url.href, "http://example.com/x");
  assert.deepEqual(checkCrawlUrl("file:///etc/passwd"), { ok: false, code: "CRAWL_URL_INVALID" });

  const redirecting: CrawlTransport = async (request) => {
    if (request.url === "https://public.example.com/robots.txt")
      return { url: request.url, status: 404, headers: new Headers(), bytes: new Uint8Array(), redirected: false };
    if (request.url === "https://public.example.com/start") {
      return {
        url: request.url,
        status: 302,
        headers: new Headers({ location: `http://127.0.0.1:${port}/admin` }),
        bytes: new Uint8Array(),
        redirected: false,
      };
    }
    return crawlTransport(request);
  };
  const web = fakeWeb({});
  const { ctx, docs } = fakeContext({ config: { mode: "single", url: "https://public.example.com/start" } });
  const result = await runCrawl(ctx, { ...web.deps, transport: redirecting });
  assert.equal(result.stats.skipped, 1);
  assert.equal(docs.size, 0);
  assert.equal(hits, 0);
});

test("an unreachable robots.txt blocks the crawl as a temporary failure, not as a refusal", async () => {
  const web = fakeWeb({ "https://example.com/robots.txt": { status: 503 }, "https://example.com/": page("Home", "<p>Home</p>") });
  const docs = new Map<string, StoredDoc>([
    [
      "https://example.com/old",
      { fileId: "f1", remoteVersion: "", contentHash: "x", filename: "old.md", title: "Old", contentType: "text/markdown", text: "" },
    ],
  ]);
  const { ctx } = fakeContext({ config: { mode: "site", url: "https://example.com/" }, docs, autoRemove: true, lastSuccessAt: new Date() });
  await assert.rejects(runCrawl(ctx, web.deps), /CRAWL_START_FAILED/);
  assert.equal(web.fetched("https://example.com/"), 0);
  assert.equal(docs.size, 1);
});

test("a request that times out is retried instead of stopping the run", async () => {
  let calls = 0;
  const web = fakeWeb({ "https://example.com/robots.txt": { status: 404 }, "https://example.com/slow": page("Slow", "<p>Eventually</p>") });
  const transport: CrawlTransport = async (request) => {
    if (request.url.endsWith("/slow") && (calls += 1) === 1) throw new Error("CRAWL_ABORTED");
    return web.deps.transport(request);
  };
  const { ctx, docs } = fakeContext({ config: { mode: "single", url: "https://example.com/slow" } });
  const result = await runCrawl(ctx, { ...web.deps, transport });
  assert.equal(result.more, false);
  assert.equal(docs.size, 1);
  assert.equal(calls, 2);
});

test("pages listed in a sitemap that redirect to another site are skipped", async () => {
  const web = fakeWeb({
    "https://example.com/robots.txt": { status: 404 },
    "https://example.com/sitemap.xml": {
      headers: { "content-type": "application/xml" },
      body: "<urlset><url><loc>https://example.com/moved</loc></url><url><loc>https://example.com/kept</loc></url></urlset>",
    },
    "https://example.com/moved": { status: 301, headers: { location: "https://elsewhere.example.org/page" } },
    "https://example.com/kept": page("Kept", "<p>Kept</p>"),
    "https://elsewhere.example.org/page": page("Elsewhere", "<p>Other site</p>"),
  });
  const { ctx, docs } = fakeContext({ config: { mode: "sitemap", url: "https://example.com/sitemap.xml" } });
  const result = await runCrawl(ctx, web.deps);
  assert.deepEqual([...docs.keys()], ["https://example.com/kept"]);
  assert.equal(result.stats.skipped, 1);
  assert.equal(web.fetched("https://elsewhere.example.org/page"), 0);
});
