import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";
import {
  BATCH_OPERATIONS,
  MAX_OPERATION_ATTEMPTS,
  applyBatchAnswer,
  coverageCounts,
  discoverOperations,
  draftCoverage,
  nextBatch,
  readBatchAnswer,
} from "@/lib/mcp/builder-agent";
import { applySpecImport, coverageOf, discoveryUrls, draftFromState, importSpecs, includedTools, markExamined } from "@/lib/mcp/builder";
import { readApiDocument } from "@/lib/mcp/openapi";
import { endpointHints } from "@/lib/mcp/docs-content";
import { memoryDocsLibrary, operationContextReader } from "@/lib/mcp/docs-index";
import { addDiscovered, buildInventory } from "@/lib/mcp/docs-inventory";
import type { JsonMap } from "@/types/gateway";
import type { HostedTool, McpBuilderComplete, McpBuilderTemplate } from "@/types/mcp";
import type { McpCoverageState, McpInventory } from "@/types/mcp-build";
import { EXPECTED_OPERATIONS, fixturePages } from "./support/html-api-docs";

const SERVER = {
  name: "Acme Inventory",
  description: "Warehouses, items, and orders",
  baseUrl: "https://api.acme.test/v2",
  internal: false,
  authType: "bearer",
  authHeader: "",
  notes: "",
};

type Listed = { id: string; method: string; path: string };

function listedOperations(prompt: string): Listed[] {
  return [...prompt.matchAll(/^### (op\d+): (GET|POST|PUT|PATCH|DELETE) (\S+)/gm)].map((match) => ({
    id: match[1]!,
    method: match[2]!,
    path: match[3]!,
  }));
}

function promptOf(messages: JsonMap[]): string {
  const user = messages.find((message) => message.role === "user");
  return typeof user?.content === "string" ? user.content : "";
}

function reply(body: unknown): ReturnType<McpBuilderComplete> {
  return Promise.resolve({ message: {}, text: JSON.stringify(body), cut: false, calls: [], toolsAccepted: false });
}

function toolOf(entry: Listed): JsonMap {
  const name = `${entry.method.toLowerCase()}_${entry.path
    .replace(/[{}]/g, "")
    .replace(/[^a-z0-9]+/gi, "_")
    .replace(/^_|_$/g, "")}`;
  return {
    operation: entry.id,
    name,
    title: name,
    description: `Calls ${entry.method} ${entry.path}.`,
    action: entry.method === "GET" ? "read" : entry.method === "DELETE" ? "delete" : "write",
    method: entry.method,
    path: entry.path,
    query: [],
    inputSchema: { type: "object", properties: {} },
  };
}

function inventoryOf(): McpInventory {
  const pages = fixturePages();
  return buildInventory({ pages, hints: pages.flatMap((page) => endpointHints(page.text, page.url)), specs: [], address: "" });
}

function runOf(template: McpBuilderTemplate, state: McpCoverageState, inventory: McpInventory, deadline = Date.now() + 60_000) {
  const library = memoryDocsLibrary(fixturePages());
  return {
    instruction: "Build every operation.",
    template,
    library,
    state,
    limit: 1000,
    address: "https://api.acme.test/v2",
    basePath: inventory.basePath,
    attachments: [],
    deadline,
    contextOf: operationContextReader(library, inventory.operations),
    checkpoint: async () => true,
  };
}

test("every operation of a multi-page HTML reference ends as a tool or with a reason", async () => {
  const inventory = inventoryOf();
  const state: McpCoverageState = { server: null, tools: [], operations: inventory.operations, extraTools: [], passes: 0 };
  const prompts: string[] = [];
  const seen = new Map<string, number>();
  const complete: McpBuilderComplete = (messages) => {
    const prompt = promptOf(messages);
    prompts.push(prompt);
    const listed = listedOperations(prompt);
    assert.ok(listed.length <= BATCH_OPERATIONS);
    const tools: JsonMap[] = [];
    const skipped: JsonMap[] = [];
    for (const entry of listed) {
      const count = (seen.get(entry.path + entry.method) ?? 0) + 1;
      seen.set(entry.path + entry.method, count);
      if (entry.path === "/your-callback") skipped.push({ operation: entry.id, reason: "A webhook Acme sends, not a call." });
      else if (entry.path === "/orders/{orderId}/cancel" && count === 1) continue;
      else tools.push(toolOf(entry));
    }
    return reply({ ...SERVER, tools, skipped });
  };
  await draftCoverage(runOf("full", state, inventory), complete);
  const counts = coverageCounts(state.operations);
  assert.equal(counts.pending, 0);
  assert.equal(counts.total, EXPECTED_OPERATIONS.length);
  assert.equal(counts.covered, EXPECTED_OPERATIONS.length - 1);
  assert.equal(counts.skipped, 1);
  const webhook = state.operations.find((entry) => entry.path === "/your-callback")!;
  assert.equal(webhook.code, "model");
  assert.equal(webhook.reason, "A webhook Acme sends, not a call.");
  const cancel = state.operations.find((entry) => entry.path === "/orders/{orderId}/cancel")!;
  assert.equal(cancel.status, "covered");
  assert.equal(cancel.attempts, 1);
  assert.equal(state.tools.length, EXPECTED_OPERATIONS.length - 1);
  assert.equal(state.server?.name, "Acme Inventory");
  const create = prompts.find((prompt) => prompt.includes(": POST /warehouses"))!;
  assert.match(create, /\| name \| string \| yes \| Display name\. \|/);
  assert.match(create, /Found on: https:\/\/docs\.acme\.test\/reference\/warehouses\.html#create-warehouse/);
  const draft = draftFromState(state, coverageOf(state, inventory), { address: { given: SERVER.baseUrl }, importedFrom: null, crawls: [] });
  assert.equal(draft.coverage?.mode, "docs");
  assert.equal(draft.included.length, EXPECTED_OPERATIONS.length - 1);
});

test("an operation the model never returns fails with a reason after its attempts", async () => {
  const inventory = inventoryOf();
  const state: McpCoverageState = { server: null, tools: [], operations: inventory.operations, extraTools: [], passes: 0 };
  let calls = 0;
  const complete: McpBuilderComplete = (messages) => {
    calls += 1;
    const listed = listedOperations(promptOf(messages)).filter((entry) => entry.method !== "DELETE");
    return reply({ ...SERVER, tools: listed.map(toolOf), skipped: [] });
  };
  await draftCoverage(runOf("full", state, inventory), complete);
  const remove = state.operations.find((entry) => entry.method === "DELETE")!;
  assert.equal(remove.status, "failed");
  assert.equal(remove.code, "no_answer");
  assert.equal(remove.attempts, MAX_OPERATION_ATTEMPTS);
  assert.equal(coverageCounts(state.operations).pending, 0);
  assert.equal(calls, 1 + MAX_OPERATION_ATTEMPTS - 1);
});

test("the read-only template skips writes and deletes before the model and drops write tools it returns", async () => {
  const inventory = inventoryOf();
  const state: McpCoverageState = { server: null, tools: [], operations: inventory.operations, extraTools: [], passes: 0 };
  const asked: string[] = [];
  const complete: McpBuilderComplete = (messages) => {
    const listed = listedOperations(promptOf(messages));
    asked.push(...listed.map((entry) => `${entry.method} ${entry.path}`));
    return reply({ ...SERVER, tools: listed.map(toolOf), skipped: [] });
  };
  await draftCoverage(runOf("readonly", state, inventory), complete);
  assert.ok(!asked.some((entry) => entry.startsWith("DELETE") || entry.startsWith("PATCH")));
  const byKey = new Map(state.operations.map((entry) => [`${entry.method} ${entry.path}`, entry]));
  assert.equal(byKey.get("DELETE /items/{itemId}")?.code, "template");
  assert.equal(byKey.get("POST /warehouses")?.code, "template");
  assert.equal(byKey.get("GET /warehouses")?.status, "covered");
  assert.ok(state.tools.every((tool) => tool.action === "read"));
});

test("a tool without an operation id is matched by method and path, extra tools are reported", () => {
  const inventory = inventoryOf();
  const state: McpCoverageState = { server: null, tools: [], operations: inventory.operations, extraTools: [], passes: 0 };
  const batch = nextBatch(state.operations).slice(0, 2);
  const answer = readBatchAnswer(
    JSON.stringify({
      ...SERVER,
      tools: [
        { ...toolOf({ id: "", method: batch[0]!.method, path: `/v2${batch[0]!.path}` }), operation: undefined },
        toolOf({ id: "", method: "GET", path: "/health" }),
      ],
      skipped: [{ operation: batch[1]!.id, reason: "Deprecated." }],
    }),
    SERVER.baseUrl,
  );
  applyBatchAnswer(state, batch, answer, { basePath: inventory.basePath, address: SERVER.baseUrl, limit: 1000, template: "full" });
  assert.equal(batch[0]!.status, "covered");
  assert.equal(batch[1]!.status, "skipped");
  assert.deepEqual(state.extraTools, ["get_health"]);
});

test("pages with API words but no endpoint are read and their operations join the inventory", async () => {
  const inventory = inventoryOf();
  const library = memoryDocsLibrary(fixturePages());
  const urls = discoveryUrls(inventory.emptyPages, false);
  assert.deepEqual(urls, ["https://docs.acme.test/reference/auth.html", "https://docs.acme.test/reference/reports.html"]);
  const read: string[] = [];
  await discoverOperations({
    library,
    urls,
    attachments: [],
    instruction: "Build every operation.",
    deadline: Date.now() + 60_000,
    complete: (messages) => {
      const prompt = promptOf(messages);
      read.push(prompt);
      return reply({
        operations: prompt.includes("Stock report")
          ? [{ method: "GET", path: "/v2/reports/stock", title: "Stock report", page: "https://docs.acme.test/reference/reports.html" }]
          : [],
      });
    },
    onBatch: async (done, found) => {
      markExamined(inventory.emptyPages, done);
      inventory.operations.push(...addDiscovered(inventory.operations, found, inventory.basePath));
      return true;
    },
  });
  assert.equal(read.length, 1);
  const added = inventory.operations.at(-1)!;
  assert.equal(`${added.method} ${added.path}`, "GET /reports/stock");
  assert.equal(added.sources[0]!.origin, "model");
  assert.ok(inventory.emptyPages.filter((page) => urls.includes(page.url)).every((page) => page.examined));
});

test("spec import covers every operation and keeps template and instruction choices visible", () => {
  const document = {
    openapi: "3.0.0",
    servers: [{ url: "https://api.acme.test/v2" }],
    paths: {
      "/warehouses": { get: { operationId: "listWarehouses" }, post: { operationId: "createWarehouse" } },
      "/warehouses/{id}": { delete: { operationId: "deleteWarehouse" } },
    },
  };
  const inventory = buildInventory({ pages: [], hints: [], specs: [{ url: "https://docs.acme.test/openapi.json", document }], address: "" });
  const tool = (name: string, method: HostedTool["method"], path: string, action: HostedTool["action"]): HostedTool => ({
    name,
    title: name,
    description: "",
    action,
    method,
    path,
    query: [],
    inputSchema: { type: "object", properties: {} },
  });
  const state: McpCoverageState = { server: null, tools: [], operations: inventory.operations, extraTools: [], passes: 0 };
  applySpecImport(
    state,
    {
      server: { ...SERVER, authType: "bearer" },
      tools: [tool("listWarehouses", "GET", "/warehouses", "read"), tool("deleteWarehouse", "DELETE", "/warehouses/{id}", "delete")],
      picked: new Set(["listWarehouses"]),
      used: ["https://docs.acme.test/openapi.json"],
      unused: [],
    },
    "custom",
    inventory.basePath,
  );
  const byName = new Map(state.operations.map((entry) => [`${entry.method} ${entry.path}`, entry]));
  assert.equal(byName.get("GET /v2/warehouses")?.status ?? byName.get("GET /warehouses")?.status, "covered");
  const create = state.operations.find((entry) => entry.method === "POST")!;
  assert.equal(create.status, "failed");
  assert.equal(create.code, "convert");
  const remove = state.operations.find((entry) => entry.method === "DELETE")!;
  assert.equal(remove.code, "instruction");
  assert.deepEqual(includedTools(state), ["listWarehouses"]);
  assert.equal(coverageOf(state, inventory).mode, "spec");
});

test("search over the docs index ranks the matching section first", async () => {
  const library = memoryDocsLibrary(fixturePages());
  const hits = await library.search("cancel order reason", 3);
  assert.equal(hits[0]!.url, "https://docs.acme.test/reference/orders.html");
  assert.equal(hits[0]!.section, "Cancel an order");
  const listed = await library.list("ware", 0, 10);
  assert.deepEqual(
    listed.pages.map((page) => page.url),
    ["https://docs.acme.test/reference/warehouses.html"],
  );
  assert.equal((await library.read("https://docs.acme.test/reference/items.html#delete-item"))?.title, "Items | Acme Inventory");
});

test("operations that share one URL, such as GraphQL fields, are covered one by one", async () => {
  const sdl = readFileSync(new URL("./fixtures/mcp-builder-eval/graphql-sdl/schema.graphql", import.meta.url), "utf8");
  const document = readApiDocument(sdl);
  assert.ok(document);
  const specs = [{ url: "https://api.acme.test/graphql", document }];
  const inventory = buildInventory({ pages: [], hints: [], specs, address: "" });
  const imported = await importSpecs(specs, "full", "", {}, 1_000);
  assert.ok(imported);
  assert.ok(imported.tools.length > 1);
  assert.equal(new Set(imported.tools.map((entry) => `${entry.method} ${entry.path}`)).size, 1);
  assert.equal(inventory.operations.length, imported.tools.length);
  const state: McpCoverageState = { server: null, tools: [], operations: inventory.operations, extraTools: [], passes: 0 };
  applySpecImport(state, imported, "full", inventory.basePath);
  assert.ok(state.operations.every((entry) => entry.status === "covered"));
  assert.deepEqual(new Set(state.operations.map((entry) => entry.tool)), new Set(imported.tools.map((entry) => entry.name)));
});
