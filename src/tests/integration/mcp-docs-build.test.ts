import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, afterAll, beforeAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { stopLocalCatalogTasks } from "@/lib/gateway/catalog/catalog-tasks";
import {
  cancelMcpBuild,
  createServerFromBuild,
  extendServerFromBuild,
  loadMcpBuild,
  retryMcpBuildOperations,
  reuseMcpBuildDocs,
  startMcpBuild,
} from "@/lib/mcp/docs-build";
import { hostedSpec } from "@/lib/mcp/hosted";
import { createProvider } from "@/lib/providers/connections";
import { BUILDER_MODEL_KEY } from "@/schemas/mcp";
import type { AuthenticatedSession } from "@/types/auth";
import type { JsonMap } from "@/types/gateway";
import type { McpBuildView } from "@/types/mcp-build";
import { EXPECTED_OPERATIONS, HTML_PAGES } from "../support/html-api-docs";
import { closeDatabase, ownerSession, uniqueName } from "./support/database";
import { preserveSetting, sessionOf, TestData } from "./support/fixtures";

const UPSTREAM = "https://builder-upstream.test/v1";
const realFetch = globalThis.fetch;
const data = new TestData();
const serverIds: string[] = [];
let origin = "";
let alias = "";
let providerId = "";
let restoreModel: (() => Promise<void>) | null = null;
const prompts: string[] = [];

function answer(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", origin);
  const html = HTML_PAGES[url.pathname];
  if (url.pathname === "/slow/") {
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body><main><h1>Slow</h1><p>GET /slow/things lists things.</p></main></body></html>");
    }, 3_000);
    return;
  }
  if (!html) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("missing");
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
}

const docsServer = createServer(answer);

function completion(content: string): Response {
  return Response.json({
    id: "chatcmpl-builder",
    object: "chat.completion",
    created: 1,
    model: "gpt-4o-mini",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
  });
}

function toolOf(id: string, method: string, path: string): JsonMap {
  const name = `${method.toLowerCase()}_${path
    .replace(/[{}]/g, "")
    .replace(/[^a-z0-9]+/gi, "_")
    .replace(/^_|_$/g, "")}`;
  return {
    operation: id,
    name,
    title: name,
    description: `Calls ${method} ${path}.`,
    action: method === "GET" ? "read" : method === "DELETE" ? "delete" : "write",
    method,
    path,
    query: [],
    inputSchema: { type: "object", properties: {} },
  };
}

function modelReply(body: JsonMap): Response {
  const messages = (body.messages as JsonMap[]) ?? [];
  const system = String(messages[0]?.content ?? "");
  const prompt = String(messages[1]?.content ?? "");
  prompts.push(prompt);
  if (system.startsWith("You find the HTTP operations")) {
    const operations = prompt.includes("Stock report")
      ? [{ method: "GET", path: "/v2/reports/stock", title: "Stock report", page: `${origin}/reference/reports.html` }]
      : [];
    return completion(JSON.stringify({ operations }));
  }
  const listed = [...prompt.matchAll(/^### (op\d+): (GET|POST|PUT|PATCH|DELETE) (\S+)/gm)];
  const tools = listed.filter((match) => match[3] !== "/your-callback").map((match) => toolOf(match[1]!, match[2]!, match[3]!));
  const skipped = listed
    .filter((match) => match[3] === "/your-callback")
    .map((match) => ({ operation: match[1], reason: "A webhook Acme sends." }));
  return completion(
    JSON.stringify({
      name: "Acme Inventory",
      description: "Warehouses, items, and orders",
      baseUrl: "https://api.acme.test/v2",
      internal: false,
      authType: "bearer",
      authHeader: "",
      notes: "",
      tools,
      skipped,
    }),
  );
}

beforeAll(async () => {
  await new Promise<void>((resolve) => docsServer.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(docsServer.address() as AddressInfo).port}`;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${UPSTREAM}/chat/completions`) return modelReply(JSON.parse(String(init?.body ?? "{}")) as JsonMap);
    if (url.startsWith(UPSTREAM)) return Response.json({ error: { message: "offline" } }, { status: 404 });
    return realFetch(input, init);
  }) as typeof fetch;
  const owner = await ownerSession();
  const created = await runAsPrincipal(owner, () =>
    createProvider({ name: uniqueName("builder-upstream"), kind: "openai_compat", baseUrl: UPSTREAM, apiKey: "sk-upstream" }),
  );
  stopLocalCatalogTasks();
  providerId = created.provider.id;
  alias = uniqueName("gpt-4o-mini");
  await db.orm.public.ModelGroup.create({
    alias,
    deployments: (relation) => relation.create([{ kind: "openai_compat", providerId, model: "gpt-4o-mini" }]),
  });
  restoreModel = await preserveSetting(BUILDER_MODEL_KEY);
  await db.orm.public.Setting.upsert({
    create: { key: BUILDER_MODEL_KEY, value: alias },
    update: { value: alias },
    conflictOn: { key: BUILDER_MODEL_KEY },
  });
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await restoreModel?.();
  for (const id of serverIds) await db.orm.public.McpServer.where({ id }).deleteAndCount();
  await db.orm.public.ModelGroup.where({ alias }).deleteAndCount();
  if (providerId) await db.orm.public.ProviderConnection.where({ id: providerId }).deleteAndCount();
  await data.cleanup();
  docsServer.closeAllConnections();
  await new Promise((resolve) => docsServer.close(resolve));
  await closeDatabase();
});

async function settle(session: AuthenticatedSession, id: string, wanted: McpBuildView["status"][] = ["done", "failed", "cancelled"]) {
  for (let tries = 0; tries < 600; tries += 1) {
    const { build } = await runAsPrincipal(session, () => loadMcpBuild({ id }));
    if (wanted.includes(build.status)) return build;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("build did not settle");
}

function docsLink(path: string) {
  return { url: `${origin}${path}`, internal: true, crawl: true, auth: "none", name: "", secret: "" };
}

test("a background build crawls HTML-only docs, drafts every operation, and creates and extends a hosted server", async () => {
  const user = await data.user({ isOwner: true });
  const session = sessionOf(user, { owner: true });
  const stranger = sessionOf(await data.user({ isOwner: true }), { owner: true });
  const started = await runAsPrincipal(session, () =>
    startMcpBuild({
      template: "full",
      instruction: "Build every operation.",
      links: [docsLink("/reference/")],
      address: "https://api.acme.test/v2",
    }),
  );
  assert.equal(started.build.status, "waiting");
  await assert.rejects(
    runAsPrincipal(stranger, () => loadMcpBuild({ id: started.build.id })),
    /NOT_FOUND/,
  );

  const done = await settle(session, started.build.id);
  assert.equal(done.status, "done", done.error);
  assert.ok((done.crawl?.stats.indexed ?? 0) >= 7);
  const coverage = done.coverage!;
  assert.equal(coverage.mode, "docs");
  assert.equal(coverage.pending, 0);
  assert.equal(coverage.failed, 0);
  const keys = coverage.operations.map((entry) => `${entry.method} ${entry.path}`);
  for (const expected of EXPECTED_OPERATIONS) assert.ok(keys.includes(expected), expected);
  assert.ok(keys.includes("GET /reports/stock"));
  const webhook = coverage.operations.find((entry) => entry.path === "/your-callback")!;
  assert.deepEqual([webhook.status, webhook.code, webhook.reason], ["skipped", "model", "A webhook Acme sends."]);
  const create = coverage.operations.find((entry) => entry.method === "POST" && entry.path === "/warehouses")!;
  assert.equal(create.sources[0]!.anchor, "create-warehouse");
  assert.ok(prompts.some((prompt) => prompt.includes(": POST /warehouses") && prompt.includes("| name | string | yes | Display name. |")));
  assert.ok(coverage.emptyPages.some((page) => page.url.endsWith("/reference/reports.html") && page.examined));

  const chunks = await db.orm.public.McpDocsChunk.where({ crawlId: done.crawlId }).aggregate((aggregate) => ({ count: aggregate.count() }));
  assert.ok(Number(chunks.count) >= 7);
  const unchunked = await db.orm.public.McpDocsPage.where({ crawlId: done.crawlId, status: "indexed", chunkedHash: "" }).aggregate(
    (aggregate) => ({
      count: aggregate.count(),
    }),
  );
  assert.equal(Number(unchunked.count), 0);

  const draft = done.draft!;
  assert.equal(draft.baseUrl, "https://api.acme.test/v2");
  assert.equal(draft.tools.length, coverage.covered);
  const held = draft.tools.find((tool) => tool.method === "DELETE")!;
  const chosen = draft.tools.filter((tool) => tool !== held).map((tool) => tool.name);
  const created = await runAsPrincipal(session, () =>
    createServerFromBuild({
      buildId: done.id,
      name: uniqueName("Acme"),
      description: draft.description,
      baseUrl: draft.baseUrl,
      internal: false,
      authType: "bearer",
      authHeader: "",
      secret: ["acme", "token", "4242"].join("-"),
      tools: chosen,
      actions: { [chosen[0]!]: "write" },
    }),
  );
  serverIds.push(created.server.id);
  const stored = await db.orm.public.McpServer.where({ id: created.server.id }).first();
  const storedTools = hostedSpec(stored!.spec).tools;
  assert.equal(storedTools.length, chosen.length);
  assert.equal(storedTools.find((tool) => tool.name === chosen[0])?.action, "write");
  const crawl = await db.orm.public.McpDocsCrawl.where({ id: done.crawlId }).first();
  assert.equal(crawl?.serverId, created.server.id);
  await assert.rejects(
    runAsPrincipal(session, () =>
      createServerFromBuild({
        buildId: done.id,
        name: uniqueName("Again"),
        description: "",
        baseUrl: draft.baseUrl,
        internal: false,
        authType: "none",
        tools: chosen,
      }),
    ),
    /VALIDATION/,
  );

  const reused = await runAsPrincipal(session, () =>
    reuseMcpBuildDocs({ serverId: created.server.id, template: "full", instruction: "Build every operation." }),
  );
  assert.equal(reused.build.crawlId, done.crawlId);
  const extended = await settle(session, reused.build.id);
  assert.equal(extended.status, "done", extended.error);
  const existing = extended.coverage!.operations.filter((entry) => entry.code === "existing");
  assert.equal(existing.length, chosen.length);
  const fresh = extended.draft!.tools.filter((tool) => !chosen.includes(tool.name));
  assert.deepEqual(
    fresh.map((tool) => `${tool.method} ${tool.path}`),
    [`${held.method} ${held.path}`],
  );
  const added = await runAsPrincipal(session, () =>
    extendServerFromBuild({ buildId: extended.id, tools: fresh.map((tool) => tool.name), actions: {} }),
  );
  assert.equal(added.added, 1);
  const after = await db.orm.public.McpServer.where({ id: created.server.id }).first();
  assert.equal(hostedSpec(after!.spec).tools.length, chosen.length + 1);
  assert.equal(JSON.stringify(after).includes("acme-token-4242"), false);
});

test("a build can be cancelled while its crawl still runs", async () => {
  const session = sessionOf(await data.user({ isOwner: true }), { owner: true });
  const started = await runAsPrincipal(session, () =>
    startMcpBuild({ template: "full", instruction: "Build every operation.", links: [docsLink("/slow/")] }),
  );
  const cancelled = await runAsPrincipal(session, () => cancelMcpBuild({ id: started.build.id }));
  assert.equal(cancelled.build.status, "cancelled");
  const crawl = await db.orm.public.McpDocsCrawl.where({ id: started.build.crawlId }).first();
  assert.equal(crawl?.status, "cancelled");
  await new Promise((resolve) => setTimeout(resolve, 3_500));
  const later = await runAsPrincipal(session, () => loadMcpBuild({ id: started.build.id }));
  assert.equal(later.build.status, "cancelled");
});

test("a build stops at its model budget, ends the rest as failed with code budget, and drafts on with a new budget when retried", async () => {
  const session = sessionOf(await data.user({ isOwner: true }), { owner: true });
  const calls = prompts.length;
  const started = await runAsPrincipal(session, () =>
    startMcpBuild({
      template: "full",
      instruction: "Build every operation.",
      links: [docsLink("/reference/")],
      address: "https://api.acme.test/v2",
      budget: { modelCalls: 1, inputTokens: 5_000_000 },
    }),
  );
  assert.deepEqual(started.build.input.budget, { modelCalls: 1, inputTokens: 5_000_000 });
  const stopped = await settle(session, started.build.id);
  assert.equal(stopped.status, "failed");
  assert.equal(stopped.error, "MCP_BUILDER_BUDGET");
  assert.equal(prompts.length - calls, 1);
  assert.deepEqual([stopped.progress.usage.modelCalls, stopped.progress.usage.exhausted], [1, true]);
  assert.ok(stopped.progress.usage.inputTokens > 0);
  const coverage = stopped.coverage!;
  assert.equal(coverage.pending, 0);
  assert.ok(coverage.failed > 0);
  assert.ok(coverage.operations.filter((entry) => entry.status === "failed").every((entry) => entry.code === "budget"));
  assert.equal(stopped.docsStored, true);

  await assert.rejects(
    runAsPrincipal(session, () => retryMcpBuildOperations({ id: stopped.id, budget: { modelCalls: 0, inputTokens: 5_000_000 } })),
    /VALIDATION/,
  );
  const retried = await runAsPrincipal(session, () =>
    retryMcpBuildOperations({ id: stopped.id, budget: { modelCalls: 40, inputTokens: 5_000_000 } }),
  );
  assert.deepEqual(retried.build.input.budget, { modelCalls: 40, inputTokens: 5_000_000 });
  assert.equal(retried.build.progress.usage.modelCalls, 0);
  const finished = await settle(session, stopped.id);
  assert.equal(finished.status, "done", finished.error);
  assert.equal(finished.coverage!.failed, 0);
  assert.equal(finished.progress.usage.exhausted, false);
  assert.ok(finished.progress.usage.modelCalls > 0 && finished.progress.usage.modelCalls <= 40);
  assert.equal(finished.progress.usage.inputTokens, finished.progress.usage.modelCalls * 10);
});
