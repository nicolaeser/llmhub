import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { fullPath, pathSkeleton, scoreBuild, scoreLine, wireParams, type EvalExpected, type EvalProduced } from "@/lib/mcp/builder-eval";
import { evalDocsPages, evalInventory, importEvalSpecs, inventoryProduced, type EvalSource } from "@/lib/mcp/builder-eval-run";
import type { HostedTool } from "@/types/mcp";

const FIXTURES = path.join(process.cwd(), "src/tests/fixtures/mcp-builder-eval");
const MAIL_ADDRESS = /[\w.+-]+@[\w-]+\.[A-Za-z]{2,}/;
const PRIVACY_TOKEN = /\[(?:EMAIL_ADDRESS|SECRET|ENV_SECRET|CONNECTION_STRING|PHONE_NUMBER|CREDIT_CARD|CRYPTO|IP_ADDRESS)(?:_\d+)?\]/;

function tool(change: Partial<HostedTool> & Pick<HostedTool, "name" | "method" | "path">): HostedTool {
  return {
    title: "",
    description: "",
    action: change.method === "GET" ? "read" : "write",
    query: [],
    inputSchema: { type: "object", properties: {} },
    ...change,
  };
}

const expected: EvalExpected = {
  baseUrl: "https://api.example.com/v1",
  auth: { type: "header", header: "X-Key" },
  operations: [
    {
      method: "GET",
      path: "/orders",
      action: "read",
      params: [
        { name: "filter", in: "query", required: false, type: "object", style: "deepObject" },
        { name: "X-Request-Id", in: "header", required: true },
      ],
    },
    {
      method: "POST",
      path: "/orders/{orderId}/files",
      action: "write",
      params: [
        { name: "orderId", in: "path" },
        { name: "file", in: "body", required: true },
      ],
      body: { encoding: "multipart", files: ["file"] },
    },
    { method: "DELETE", path: "/orders/{orderId}", action: "delete" },
  ],
};

const perfect: EvalProduced = {
  server: { baseUrl: "https://api.example.com/v1/", authType: "header", authHeader: "x-key" },
  tools: [
    tool({
      name: "list_orders",
      method: "GET",
      path: "/orders",
      inputSchema: { type: "object", properties: { filter: { type: "object" }, X_Request_Id: { type: "string" } }, required: ["X_Request_Id"] },
      params: [
        { arg: "filter", name: "filter", in: "query", style: "deepObject" },
        { arg: "X_Request_Id", name: "X-Request-Id", in: "header" },
      ],
    }),
    tool({
      name: "upload_file",
      method: "POST",
      path: "/orders/{id}/files",
      inputSchema: { type: "object", properties: { id: { type: "string" }, file: { type: "object" } }, required: ["id", "file"] },
      body: { encoding: "multipart", files: ["file"] },
    }),
    tool({
      name: "delete_order",
      method: "DELETE",
      path: "/orders/{orderId}",
      action: "delete",
      inputSchema: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] },
    }),
  ],
};

test("path helpers join base paths once and ignore placeholder names and fragments", () => {
  assert.equal(pathSkeleton("/Orders/{orderId}/"), "/orders/{}");
  assert.equal(pathSkeleton("/Drivers('{Code}')"), "/drivers({})");
  assert.equal(pathSkeleton("/graphql#recipe"), "/graphql");
  assert.equal(fullPath("https://api.example.com/v1", "/orders"), "/v1/orders");
  assert.equal(fullPath("https://api.example.com/v1", "/v1/orders"), "/v1/orders");
  assert.equal(fullPath("https://api.example.com", "/orders"), "/orders");
});

test("wireParams reads params, legacy query lists, path placeholders, and body fields", () => {
  const params = wireParams(
    tool({
      name: "x",
      method: "POST",
      path: "/items/{itemId}",
      query: ["page"],
      inputSchema: {
        type: "object",
        properties: { itemId: { type: "integer" }, page: { type: "integer" }, trace: { type: "string" }, displayName: { type: "string" } },
        required: ["displayName"],
      },
      params: [{ arg: "trace", name: "X-Trace", in: "header" }],
      body: { encoding: "json", fields: { displayName: "display_name" } },
    }),
  );
  assert.deepEqual(
    params.map((param) => `${param.in}:${param.name}:${param.required}:${param.type}`),
    ["path:itemId:true:integer", "header:X-Trace:false:string", "query:page:false:integer", "body:display_name:true:string"],
  );
});

test("a perfect build scores 1 with no findings", () => {
  const score = scoreBuild(perfect, expected);
  assert.equal(score.score, 1);
  assert.deepEqual(score.findings, []);
  assert.deepEqual(score.operations, { expected: 3, produced: 3, matched: 3, recall: 1, precision: 1, f1: 1 });
  assert.equal(score.params.recall, 1);
  assert.equal(score.queryStyle.rate, 1);
  assert.equal(score.baseUrl, true);
  assert.equal(score.auth, true);
});

test("mistakes are reported with Jev categories and lower the score", () => {
  const broken: EvalProduced = {
    server: { baseUrl: "https://other.example.com/v1", authType: "bearer", authHeader: "" },
    tools: [
      tool({
        name: "list_orders",
        method: "GET",
        path: "/orders",
        action: "write",
        query: ["filter", "X-Request-Id", "verbose"],
        inputSchema: {
          type: "object",
          properties: { filter: { type: "string" }, "X-Request-Id": { type: "string" }, verbose: { type: "boolean" } },
        },
      }),
      tool({
        name: "upload_file",
        method: "PUT",
        path: "/orders/{id}/files",
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      }),
      tool({ name: "invented", method: "GET", path: "/reports" }),
    ],
  };
  const score = scoreBuild(broken, expected);
  const categories = score.categories;
  assert.equal(categories.action_wrong, 1);
  assert.equal(categories.query_style, 1);
  assert.equal(categories.param_type, 1);
  assert.equal(categories.param_location, 1);
  assert.equal(categories.param_required, 1);
  assert.equal(categories.param_invented, 1);
  assert.equal(categories.method_wrong, 1);
  assert.equal(categories.operation_wrong, 1);
  assert.equal(categories.operation_invented, 1);
  assert.equal(categories.base_url_wrong, 1);
  assert.equal(categories.auth_wrong, 1);
  assert.deepEqual(score.operations, { expected: 3, produced: 3, matched: 1, recall: 1 / 3, precision: 1 / 3, f1: 1 / 3 });
  assert.ok(score.score < 0.3, String(score.score));
  assert.equal(score.baseUrl, false);
  assert.equal(score.auth, false);
  const missing = score.perOperation.find((entry) => entry.operation === "DELETE /orders/{orderId}")!;
  assert.deepEqual([missing.tool, missing.score], [null, 0]);
  assert.match(scoreLine("broken", score), /^broken\s+\d+%\s+ops 1\/3/);
});

test("body encoding, file parts, root bodies, headers, and responses are checked", () => {
  const score = scoreBuild(
    {
      server: { baseUrl: "https://api.example.com", authType: "none", headers: {} },
      tools: [
        tool({ name: "upload", method: "POST", path: "/files", inputSchema: { type: "object", properties: { file: { type: "string" } } } }),
        tool({ name: "list", method: "GET", path: "/files", response: { kind: "json" } }),
      ],
    },
    {
      headers: { "Api-Version": "2" },
      operations: [
        { method: "POST", path: "/files", body: { encoding: "multipart", files: ["file"], root: false } },
        { method: "GET", path: "/files", response: { kind: "json", items: "/data" }, headers: { Accept: "application/json" } },
      ],
    },
  );
  assert.equal(score.categories.body_encoding, 1);
  assert.equal(score.categories.body_shape, 1);
  assert.equal(score.categories.response_wrong, 1);
  assert.equal(score.categories.header_missing, 2);
  assert.equal(score.body.checked, 3);
  assert.equal(score.body.correct, 1);
});

test("named expected operations disambiguate tools that share one endpoint", () => {
  const graphql = (name: string) =>
    tool({ name, method: "POST", path: "/graphql", body: { encoding: "json", into: "variables", fixed: { query: name } } });
  const score = scoreBuild(
    { server: { baseUrl: "https://api.example.com", authType: "none" }, tools: [graphql("get_user"), graphql("create_user"), graphql("extra")] },
    {
      operations: [
        { method: "POST", path: "/graphql", name: "create_user" },
        { method: "POST", path: "/graphql", name: "get_user" },
      ],
    },
  );
  assert.deepEqual(
    score.perOperation.map((entry) => entry.tool),
    ["create_user", "get_user"],
  );
  assert.equal(score.categories.operation_invented, 1);
});

function caseSources(name: string): { kind: string; sources: EvalSource[]; expected: EvalExpected; address: string } {
  const raw = JSON.parse(readFileSync(path.join(FIXTURES, name, "expected.json"), "utf8")) as {
    kind: string;
    address?: string;
    sources: { file: string; url?: string }[];
    expected: EvalExpected;
  };
  return {
    kind: raw.kind,
    address: raw.address ?? "",
    expected: raw.expected,
    sources: raw.sources.map((source) => ({
      file: source.file,
      url: source.url ?? "",
      text: readFileSync(path.join(FIXTURES, name, source.file), "utf8"),
    })),
  };
}

test("every fixture is small, synthetic, and free of privacy placeholder tokens", () => {
  const cases = readdirSync(FIXTURES);
  for (const required of ["openapi-forms", "postman-only", "har-only", "prose-docs", "proxmox-like", "graphql-sdl"])
    assert.ok(cases.includes(required), required);
  for (const name of cases) {
    for (const file of readdirSync(path.join(FIXTURES, name))) {
      const text = readFileSync(path.join(FIXTURES, name, file), "utf8");
      assert.ok(text.length < 12_000, `${name}/${file} is ${text.length} bytes`);
      assert.ok(!PRIVACY_TOKEN.test(text), `${name}/${file} holds a privacy placeholder`);
      assert.ok(!MAIL_ADDRESS.test(text), `${name}/${file} holds a mail address`);
    }
  }
});

test("deterministic imports of the spec fixtures keep their baseline", () => {
  const floors: Record<string, number> = {
    "openapi-forms": 1,
    "postman-only": 1,
    "har-only": 1,
    "graphql-sdl": 1,
    openrpc: 1,
    "proxmox-like": 1,
    "odata-csdl": 0.5,
  };
  for (const [name, floor] of Object.entries(floors)) {
    const entry = caseSources(name);
    assert.equal(entry.kind, "spec");
    const score = scoreBuild(importEvalSpecs(entry.sources, entry.address), entry.expected);
    assert.ok(score.score >= floor, `${name} scored ${score.score}: ${JSON.stringify(score.findings.slice(0, 5))}`);
  }
});

test("the prose docs fixture yields an inventory baseline without a model", () => {
  const entry = caseSources("prose-docs");
  const pages = evalDocsPages(entry.sources);
  assert.equal(pages.length, 2);
  assert.ok(pages[0]!.text.includes("Create an invoice"));
  const inventory = evalInventory(pages, entry.address);
  const produced = inventoryProduced(inventory, entry.expected.baseUrl ?? "");
  const score = scoreBuild(produced, {
    baseUrl: entry.expected.baseUrl,
    operations: entry.expected.operations.map(({ method, path: route }) => ({ method, path: route })),
  });
  assert.ok(score.operations.matched >= 3, JSON.stringify(inventory.operations.map((operation) => `${operation.method} ${operation.path}`)));
  assert.equal(score.categories.operation_invented ?? 0, 0);
});

test("separate bracket query parameters count as the documented deepObject parameter", () => {
  const tool: HostedTool = {
    name: "list_orders",
    title: "",
    description: "",
    action: "read",
    method: "GET",
    path: "/orders",
    query: [],
    inputSchema: { type: "object", properties: { filter_status: { type: "string" }, filter_region: { type: "string" } } },
    params: [
      { arg: "filter_status", name: "filter[status]", in: "query" },
      { arg: "filter_region", name: "filter[region]", in: "query" },
    ],
  };
  const score = scoreBuild(
    { server: null, tools: [tool] },
    { operations: [{ method: "GET", path: "/orders", params: [{ name: "filter", in: "query", style: "deepObject", explode: true }] }] },
  );
  assert.deepEqual(score.findings, []);
  assert.equal(score.params.found, 1);
});
