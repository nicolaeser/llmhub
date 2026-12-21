import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, afterAll, beforeAll } from "bun:test";
import db from "@/lib/db/prisma";
import {
  addCrawlUrls,
  cancelCrawl,
  crawlEndpointHints,
  crawlSpecs,
  crawlStatus,
  listCrawlPages,
  readCrawlPage,
  recrawl,
  retryFailed,
  startCrawl,
} from "@/lib/mcp/docs-job";
import type { McpDocsCrawlView } from "@/types/mcp-docs";
import type { McpDocsLink } from "@/types/mcp";
import { closeDatabase } from "./support/database";
import { TestData } from "./support/fixtures";

const data = new TestData();
const token = ["docs", "-key-", "9f8e7d6c5b4a"].join("");
let flakyUp = false;
const hanging: { path: string; closed: Promise<void>; res: ServerResponse }[] = [];
let origin = "";

function page(title: string, body: string): string {
  return `<!doctype html><html><head><title>${title}</title></head><body><nav class="sidebar"><a href="/docs/">Home</a><a href="/docs/nodes.html">Nodes</a><a href="/docs/flaky.html">Flaky</a></nav><main><h1>${title}</h1>${body}</main><footer>Footer</footer></body></html>`;
}

function answer(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", origin);
  const send = (status: number, type: string, body: string) => {
    res.writeHead(status, { "content-type": type });
    res.end(body);
  };
  if (url.pathname.startsWith("/slow/")) {
    if (url.pathname === "/slow/")
      send(200, "text/html", page("Slow", '<p>Slow start page with links to wait on for a while.</p><a href="/slow/wait.html">wait</a>'));
    else hanging.push({ path: url.pathname, res, closed: new Promise((resolve) => res.on("close", () => resolve())) });
    return;
  }
  if (req.headers.authorization !== `Bearer ${token}`) return send(401, "text/plain", "no");
  if (url.pathname === "/docs/") {
    return send(
      200,
      "text/html",
      page("Docs", `<p>Start page of the node API. The key ${token} is never stored.</p><a href="/openapi.json">spec</a>`),
    );
  }
  if (url.pathname === "/docs/nodes.html") {
    return send(
      200,
      "text/html",
      page(
        "Nodes",
        `<h2 id="list-nodes">List nodes</h2><p><code>GET /api2/json/nodes/{node}/status</code></p>
        <table><tr><th>Name</th><th>Type</th><th>Description</th></tr><tr><td>node</td><td>string</td><td>Node name.</td></tr></table>`,
      ),
    );
  }
  if (url.pathname === "/docs/flaky.html") {
    return flakyUp
      ? send(200, "text/html", page("Flaky", "<p>Back again after the outage and readable now.</p>"))
      : send(404, "text/plain", "gone");
  }
  if (url.pathname === "/docs/extra.html") return send(200, "text/html", page("Extra", "<p>Only reachable when added by hand later on.</p>"));
  if (url.pathname === "/openapi.json") {
    return send(
      200,
      "application/json",
      JSON.stringify({ openapi: "3.0.0", info: { title: "Nodes", version: "1" }, paths: { "/nodes": { get: { responses: {} } } } }),
    );
  }
  send(404, "text/plain", "missing");
}

const server = createServer(answer);

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const entry of hanging) entry.res.destroy();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await data.cleanup();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await closeDatabase();
});

function link(path: string, change: Partial<McpDocsLink> = {}): McpDocsLink {
  return { url: `${origin}${path}`, internal: true, crawl: true, auth: "bearer", name: "", secret: token, ...change };
}

async function settled(id: string, actor: { userId: string }, statuses = ["done", "failed", "cancelled"]): Promise<McpDocsCrawlView> {
  for (let tries = 0; tries < 300; tries += 1) {
    const view = await crawlStatus(id, actor);
    if (view && statuses.includes(view.status)) return view;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("crawl did not settle");
}

test("a docs crawl runs as a background job, reports every page, and can be retried, extended and re-crawled", async () => {
  const owner = await data.user();
  const other = await data.user();
  const actor = { userId: owner.id };
  const id = await startCrawl(
    {
      links: [link("/docs/#/nodes")],
      pages: [{ name: "notes.md", kind: "file", text: "Uploaded notes about POST /api2/json/nodes/{node}/qemu." }],
    },
    actor,
  );
  const stored = await db.orm.public.McpDocsCrawl.where({ id }).first();
  assert.match(JSON.stringify(stored!.config), /"secret":"enc1:/);
  assert.doesNotMatch(JSON.stringify(stored!.config), new RegExp(token));
  assert.equal(await crawlStatus(id, { userId: other.id }), null);

  const done = await settled(id, actor);
  assert.equal(done.status, "done");
  assert.equal(done.stats.queued, 0);
  assert.ok(done.stats.indexed >= 3);
  assert.equal(done.stats.failed, 1);
  assert.equal(done.links[0]!.url, `${origin}/docs/`);
  assert.equal(JSON.stringify(done).includes(token), false);

  const failed = await listCrawlPages(id, actor, { status: "failed" });
  assert.deepEqual(
    failed!.pages.map((entry) => [entry.url, entry.reason]),
    [[`${origin}/docs/flaky.html`, "not_found"]],
  );
  const start = await readCrawlPage(id, actor, `${origin}/docs/`);
  assert.doesNotMatch(start!.text, new RegExp(token));
  assert.doesNotMatch(start!.text, /Footer/);
  const nodes = await readCrawlPage(id, actor, `${origin}/docs/nodes.html`);
  assert.deepEqual(
    nodes!.sections.map((section) => section.anchor),
    ["nodes", "list-nodes"],
  );
  assert.equal(nodes!.hints[0]!.path, "/api2/json/nodes/{node}/status");
  const hints = await crawlEndpointHints(id, actor);
  assert.deepEqual(hints!.map((hint) => `${hint.method} ${hint.path}`).sort(), [
    "GET /api2/json/nodes/{node}/status",
    "POST /api2/json/nodes/{node}/qemu",
  ]);
  const specs = await crawlSpecs(id, actor);
  assert.deepEqual(
    specs!.map((spec) => [spec.url, spec.title]),
    [[`${origin}/openapi.json`, "Nodes"]],
  );
  const uploads = await listCrawlPages(id, actor, { query: "notes" });
  assert.deepEqual(
    uploads!.pages.map((entry) => [entry.url, entry.kind, entry.status]),
    [["upload:1/notes.md", "file", "indexed"]],
  );
  const paged = await listCrawlPages(id, actor, { limit: 2 });
  assert.equal(paged!.pages.length, 2);
  const rest = await listCrawlPages(id, actor, { limit: 500, cursor: paged!.next! });
  assert.equal(paged!.pages.length + rest!.pages.length, done.stats.found);

  flakyUp = true;
  await retryFailed(id, actor);
  const retried = await settled(id, actor);
  assert.equal(retried.status, "done");
  assert.equal(retried.stats.failed, 0);
  assert.equal((await readCrawlPage(id, actor, `${origin}/docs/flaky.html`))!.status, "indexed");

  await addCrawlUrls(id, actor, [`${origin}/docs/extra.html`, "https://elsewhere.example.com/x"]);
  await settled(id, actor);
  assert.equal((await readCrawlPage(id, actor, `${origin}/docs/extra.html`))!.status, "indexed");
  assert.equal(await readCrawlPage(id, actor, "https://elsewhere.example.com/x"), null);

  const again = await recrawl(id, actor);
  assert.ok(again && again !== id);
  const second = await settled(again!, actor);
  assert.equal(second.status, "done");
  assert.equal((await readCrawlPage(again!, actor, "upload:1/notes.md"))!.status, "indexed");
});

test("cancelling a running crawl ends it at once and marks what was left", async () => {
  const owner = await data.user();
  const actor = { userId: owner.id };
  const id = await startCrawl({ links: [link("/slow/", { auth: "none", secret: "" })], respectRobots: false }, actor);
  for (let tries = 0; tries < 200 && !hanging.some((entry) => entry.path === "/slow/wait.html"); tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const cancelled = await cancelCrawl(id, actor);
  assert.equal(cancelled!.status, "cancelled");
  await Promise.all(hanging.map((entry) => entry.closed));
  const view = await settled(id, actor, ["cancelled"]);
  assert.equal(view.stats.queued, 0);
  assert.equal((await readCrawlPage(id, actor, `${origin}/slow/wait.html`))!.reason, "cancelled");
});

test("a crawl with only uploaded pages finishes done and blocked addresses are refused up front", async () => {
  const owner = await data.user();
  const actor = { userId: owner.id };
  const id = await startCrawl({ links: [], pages: [{ name: "", kind: "page", text: "Pasted docs." }] }, actor);
  const view = await settled(id, actor);
  assert.equal(view.status, "done");
  assert.equal(view.stats.indexed, 1);
  await assert.rejects(startCrawl({ links: [link("/docs/", { internal: false })] }, actor), /MCP_URL_/);
  await assert.rejects(startCrawl({ links: [] }, actor), /VALIDATION/);
});
