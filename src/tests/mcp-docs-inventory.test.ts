import assert from "node:assert/strict";
import { test } from "bun:test";
import { endpointHints } from "@/lib/mcp/docs-content";
import {
  addDiscovered,
  buildInventory,
  detectBasePath,
  endpointsInText,
  foldExamples,
  normalizePath,
  operationContext,
  specOperations,
} from "@/lib/mcp/docs-inventory";
import type { McpOperation } from "@/types/mcp-build";
import { EXPECTED_OPERATIONS, fixturePages } from "./support/html-api-docs";

function operation(method: McpOperation["method"], path: string): McpOperation {
  return { id: "", method, path, title: "", sources: [], status: "pending", tool: "", code: "", reason: "", attempts: 0 };
}

test("paths are normalized to one parameter style and junk is rejected", () => {
  assert.equal(normalizePath("/v1/users/:userId/keys?force=1"), "/v1/users/{userId}/keys");
  assert.equal(normalizePath("/v1/users/<user-id>/"), "/v1/users/{user_id}");
  assert.equal(normalizePath("/v1/users/%7Bid%7D."), "/v1/users/{id}");
  assert.equal(normalizePath("/v1/things/{id}})"), "/v1/things/{id}");
  assert.equal(normalizePath("/"), null);
  assert.equal(normalizePath("/docs/index.html"), null);
  assert.equal(normalizePath("/{id}"), null);
  assert.equal(normalizePath("/a/../b"), null);
});

test("method and path pairs, HTTP request lines, and curl commands are found in text", () => {
  const text = `## List nodes
GET /api2/json/nodes
| Method | POST | /nodes/:node/qemu |
GET /api2/json/version HTTP/1.1
curl -H "Authorization: PVEAPIToken=$TOKEN" \\
  -X DELETE https://pve.example.com:8006/api2/json/nodes/pve1/qemu/100
curl -d 'x=1' "{{baseUrl}}/access/ticket"
Use PUT/PATCH to update. GET / is the root. See GET /docs/index.html.`;
  const found = endpointsInText(text).map((entry) => `${entry.method} ${entry.path}`);
  assert.deepEqual(found, [
    "GET /api2/json/nodes",
    "POST /nodes/{node}/qemu",
    "GET /api2/json/version",
    "DELETE /api2/json/nodes/pve1/qemu/100",
    "DELETE /api2/json/nodes/pve1/qemu/100",
    "POST /access/ticket",
  ]);
  assert.equal(endpointsInText(text)[0]!.title, "List nodes");
});

test("the API base path is detected from absolute examples and stripped", () => {
  const found = [
    { method: "GET", path: "/api2/json/nodes", absolute: true },
    { method: "GET", path: "/nodes", absolute: false },
    { method: "POST", path: "/api2/json/access/ticket", absolute: true },
  ];
  assert.equal(detectBasePath(found, ""), "/api2/json");
  assert.equal(detectBasePath(found, "https://pve.example.com:8006/api2"), "/api2");
});

test("concrete examples fold into the documented template, also of another method", () => {
  const folded = foldExamples([
    operation("DELETE", "/items/{itemId}"),
    operation("PATCH", "/items/sku-1"),
    operation("DELETE", "/items/sku-2"),
    operation("GET", "/items"),
  ]);
  assert.deepEqual(
    folded.map((entry) => `${entry.method} ${entry.path}`),
    ["DELETE /items/{itemId}", "PATCH /items/{itemId}", "GET /items"],
  );
});

test("an HTML-only reference without any spec yields every endpoint once, with its section", () => {
  const pages = fixturePages();
  const hints = pages.flatMap((page) => endpointHints(page.text, page.url));
  const inventory = buildInventory({ pages, hints, specs: [], address: "" });
  assert.equal(inventory.basePath, "/v2");
  assert.deepEqual(
    inventory.operations.map((entry) => `${entry.method} ${entry.path}`),
    EXPECTED_OPERATIONS,
  );
  const create = inventory.operations.find((entry) => entry.method === "POST" && entry.path === "/warehouses")!;
  assert.equal(create.sources[0]!.anchor, "create-warehouse");
  assert.equal(create.sources[0]!.url, "https://docs.acme.test/reference/warehouses.html");
  assert.equal(create.title, "Create a warehouse");
  const empty = new Map(inventory.emptyPages.map((page) => [page.url, page]));
  assert.equal(empty.get("https://docs.acme.test/reference/reports.html")?.signal, true);
  assert.deepEqual(empty.get("https://docs.acme.test/reference/auth.html")?.sections, ["Authentication", "Tokens", "Errors"]);
  assert.equal(empty.has("https://docs.acme.test/reference/warehouses.html"), false);
});

test("the inventory works without crawler hints from its own text extraction", () => {
  const pages = fixturePages();
  const inventory = buildInventory({ pages, hints: [], specs: [], address: "https://api.acme.test/v2" });
  assert.deepEqual(
    inventory.operations.map((entry) => `${entry.method} ${entry.path}`).sort(),
    [...EXPECTED_OPERATIONS].sort(),
  );
});

test("spec operations and page mentions of the same endpoint merge into one operation", () => {
  const document = {
    openapi: "3.0.0",
    servers: [{ url: "https://api.acme.test/v2" }],
    paths: {
      "/warehouses": { get: { operationId: "listWarehouses", summary: "List warehouses" } },
      "/warehouses/{id}": { get: { summary: "Get a warehouse" }, delete: {} },
    },
  };
  assert.deepEqual(
    specOperations(document).map((entry) => `${entry.method} ${entry.path}`),
    ["GET /v2/warehouses", "GET /v2/warehouses/{id}", "DELETE /v2/warehouses/{id}"],
  );
  const pages = fixturePages();
  const inventory = buildInventory({ pages, hints: [], specs: [{ url: "https://docs.acme.test/openapi.json", document }], address: "" });
  const list = inventory.operations.filter((entry) => entry.method === "GET" && entry.path === "/warehouses");
  assert.equal(list.length, 1);
  assert.deepEqual(list[0]!.sources.map((source) => source.origin).sort(), ["spec", "text"]);
  assert.ok(inventory.operations.some((entry) => entry.method === "PATCH" && entry.path === "/items/{itemId}"));
});

test("operations found by the model are added once and keep numbering", () => {
  const existing = [{ ...operation("GET", "/reports"), id: "op4" }];
  const added = addDiscovered(
    existing,
    [
      { method: "GET", path: "/v2/reports", title: "Report", url: "https://docs.acme.test/reference/reports.html" },
      { method: "GET", path: "/v2/reports/{warehouse}", title: "Stock report", url: "https://docs.acme.test/reference/reports.html" },
      { method: "GET", path: "not a path", title: "", url: "" },
    ],
    "/v2",
  );
  assert.deepEqual(
    added.map((entry) => `${entry.id} ${entry.method} ${entry.path} ${entry.sources[0]!.origin}`),
    ["op5 GET /reports/{warehouse} model"],
  );
});

test("the context of an operation ends where the next one starts", () => {
  const text = "Intro\n\n## A\nGET /a\nreturns a\n\n## B\nGET /b\nreturns b";
  const offsets = endpointsInText(text).map((entry) => entry.offset);
  const context = operationContext(text, offsets[0]!, offsets.slice(1));
  assert.match(context, /GET \/a/);
  assert.doesNotMatch(context, /GET \/b/);
});
