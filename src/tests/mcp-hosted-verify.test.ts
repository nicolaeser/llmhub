import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  applyVerification,
  chainedArgs,
  hostedSender,
  inferOutputSchema,
  runVerification,
  sampleItem,
  type VerifyExchange,
  type VerifySend,
} from "@/lib/mcp/hosted-verify";
import { VERIFY_MAX_CALLS } from "@/schemas/mcp-verify";
import type { JsonMap } from "@/types/gateway";
import type { HostedTool, McpFetch } from "@/types/mcp";

function tool(name: string, method: HostedTool["method"], path: string, extra: Partial<HostedTool> = {}): HostedTool {
  const params = [...path.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)].map((match) => match[1]!);
  return {
    name,
    title: "",
    description: "",
    action: method === "GET" ? "read" : method === "DELETE" ? "delete" : "write",
    method,
    path,
    query: [],
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(params.map((param) => [param, { type: "string" }])),
      ...(params.length ? { required: params } : {}),
    },
    ...extra,
  };
}

const PETS = [
  tool("list_pets", "GET", "/pets"),
  tool("get_pet", "GET", "/pets/{petId}"),
  tool("list_toys", "GET", "/pets/{petId}/toys"),
  tool("get_toy", "GET", "/pets/{petId}/toys/{toyId}"),
  tool("create_pet", "POST", "/pets"),
  tool("delete_pet", "DELETE", "/pets/{petId}"),
  tool("search_pets", "POST", "/pets/search", { action: "read" }),
];

type Call = { tool: string; args: JsonMap };

function fakeSend(answers: Record<string, (args: JsonMap) => VerifyExchange>, calls: Call[]): VerifySend {
  return async (called, args) => {
    calls.push({ tool: called.name, args });
    const answer = answers[called.name];
    return answer ? answer(args) : { status: 404, body: null };
  };
}

const PET_ANSWERS: Record<string, (args: JsonMap) => VerifyExchange> = {
  list_pets: () => ({ status: 200, body: { data: [{ id: 7, name: "Rex", owner: "person-a" }], next: null } }),
  get_pet: (args) => ({ status: args.petId === 7 ? 200 : 404, body: { id: 7, name: "Rex", tags: [{ id: 1, label: "good" }] } }),
  list_toys: (args) => ({ status: 200, body: [{ toyId: "ball-1", petId: args.petId }] }),
  get_toy: (args) => ({ status: args.toyId === "ball-1" ? 200 : 404, body: { toyId: "ball-1", color: "red" } }),
  search_pets: () => ({ status: 200, body: { results: [] } }),
};

test("verification calls lists first, chains ids into detail tools, and never calls writes", async () => {
  const calls: Call[] = [];
  const run = await runVerification(PETS, fakeSend(PET_ANSWERS, calls), { allowReadPosts: false });
  assert.deepEqual(
    calls.map((call) => call.tool),
    ["list_pets", "get_pet", "list_toys", "get_toy"],
  );
  assert.deepEqual(calls[1]!.args, { petId: 7 });
  assert.deepEqual(calls[3]!.args, { petId: 7, toyId: "ball-1" });
  const byName = new Map(run.results.map((entry) => [entry.tool, entry]));
  assert.equal(byName.get("get_pet")!.status, "passed");
  assert.equal(byName.get("get_pet")!.source, "chained");
  assert.equal(byName.get("list_pets")!.source, "plain");
  assert.equal(byName.get("create_pet")!.skip, "write");
  assert.equal(byName.get("delete_pet")!.skip, "write");
  assert.equal(byName.get("search_pets")!.skip, "post");
  assert.equal(run.calls, 4);
  assert.equal(run.capped, false);
  assert.deepEqual([...run.updates.keys()].sort(), ["get_pet", "get_toy", "list_pets", "list_toys"]);
});

test("read POST tools run only when the operator allows them", async () => {
  const calls: Call[] = [];
  const run = await runVerification(PETS, fakeSend(PET_ANSWERS, calls), { allowReadPosts: true });
  assert.ok(calls.some((call) => call.tool === "search_pets"));
  assert.ok(!calls.some((call) => call.tool === "create_pet" || call.tool === "delete_pet"));
  assert.equal(run.results.find((entry) => entry.tool === "search_pets")!.status, "passed");
});

test("verification stops at the call cap and the time cap", async () => {
  const many = Array.from({ length: VERIFY_MAX_CALLS + 5 }, (_, index) => tool(`list_${index}`, "GET", `/things${index}`));
  const calls: Call[] = [];
  const capped = await runVerification(many, fakeSend({}, calls), { allowReadPosts: false, maxCalls: 100 });
  assert.equal(calls.length, VERIFY_MAX_CALLS);
  assert.equal(capped.capped, true);
  assert.equal(capped.results.filter((entry) => entry.skip === "limit").length, 5);

  let clock = 0;
  const slow: VerifySend = async () => {
    clock += 40_000;
    return { status: 200, body: {} };
  };
  const timed = await runVerification(many.slice(0, 5), slow, { allowReadPosts: false, totalMs: 90_000, now: () => clock });
  assert.equal(timed.calls, 3);
  assert.equal(timed.capped, true);
});

test("a rate limit answer ends the run and the tool stays inconclusive", async () => {
  const calls: Call[] = [];
  const run = await runVerification(
    [tool("a", "GET", "/a"), tool("b", "GET", "/b")],
    fakeSend({ a: () => ({ status: 429, body: null }) }, calls),
    { allowReadPosts: false },
  );
  assert.equal(calls.length, 1);
  assert.equal(run.results[0]!.status, "untested");
  assert.equal(run.results[1]!.skip, "limit");
});

test("auth refusals and transport errors fail with codes, example ids that miss stay inconclusive", async () => {
  const withExample = tool("get_order", "GET", "/orders/{orderId}", { examples: [{ orderId: "ord-1" }] });
  const run = await runVerification(
    [tool("me", "GET", "/me"), tool("down", "GET", "/down"), withExample],
    async (called) => {
      if (called.name === "me") return { status: 401, body: null };
      if (called.name === "down") return { error: "MCP_TIMEOUT" };
      return { status: 404, body: null };
    },
    { allowReadPosts: false, at: () => new Date("2026-12-16T10:00:00.000Z") },
  );
  assert.deepEqual(
    run.results.map((entry) => [entry.tool, entry.status, entry.code, entry.source]),
    [
      ["me", "failed", "MCP_AUTH_FAILED", "plain"],
      ["down", "failed", "MCP_TIMEOUT", "plain"],
      ["get_order", "untested", "MCP_HTTP_ERROR", "example"],
    ],
  );
  assert.deepEqual(run.updates.get("me")!.verification, {
    status: "failed",
    httpStatus: 401,
    code: "MCP_AUTH_FAILED",
    at: "2026-12-16T10:00:00.000Z",
  });
});

test("tools whose required values no answer provides are skipped without a call", async () => {
  const calls: Call[] = [];
  const run = await runVerification([tool("get_invoice", "GET", "/invoices/{invoiceId}")], fakeSend({}, calls), { allowReadPosts: false });
  assert.equal(calls.length, 0);
  assert.equal(run.results[0]!.skip, "args");
  assert.equal(run.updates.size, 0);
});

test("chained arguments prefer the parent list and matching field names", () => {
  const detail = tool("get_repo", "GET", "/orgs/{org}/repos/{repoName}");
  const samples = [
    { path: "/orgs", args: {}, item: { login: "acme", id: 1 } },
    { path: "/orgs/{org}/repos", args: { org: "acme" }, item: { id: 99, name: "hub", full_name: "acme/hub" } },
  ];
  assert.deepEqual(chainedArgs(detail, samples), { org: "acme", repoName: "hub" });
  assert.equal(chainedArgs(tool("get_user", "GET", "/users/{userId}"), samples), null);
  assert.deepEqual(sampleItem(tool("x", "GET", "/x", { response: { items: "/payload/list" } }), { payload: { list: [{ id: "a" }] } }), {
    id: "a",
  });
  assert.deepEqual(sampleItem(tool("x", "GET", "/x"), { id: 5, tags: [{ id: 1 }] }), { id: 5, tags: [{ id: 1 }] });
});

test("inferred output schemas carry types only, stay nullable, depth-limited, and treat id-keyed maps as maps", () => {
  const body = {
    id: 7,
    name: "Secret Pet Name",
    active: true,
    owner: { email: "someone-at-example", address: { city: "Somewhere", geo: { lat: 1.5, deep: { deeper: "x" } } } },
    tags: [{ label: "first" }, { label: "second", weight: 2 }],
    byId: { "123": { v: 1 }, "456": { v: 2 } },
    nothing: null,
  };
  const schema = inferOutputSchema(body)!;
  const text = JSON.stringify(schema);
  for (const value of ["Secret Pet Name", "someone-at-example", "Somewhere", "first", "123", "456"]) {
    assert.ok(!text.includes(value), `schema leaks ${value}`);
  }
  assert.equal(schema.type, "object");
  const properties = schema.properties as Record<string, JsonMap>;
  assert.deepEqual(properties.id, { type: ["number", "null"] });
  assert.deepEqual(properties.active, { type: ["boolean", "null"] });
  assert.deepEqual(properties.nothing, {});
  assert.deepEqual(properties.tags, {
    type: ["array", "null"],
    items: {
      type: ["object", "null"],
      properties: { label: { type: ["string", "null"] }, weight: { type: ["number", "null"] } },
    },
  });
  assert.deepEqual(properties.byId, {
    type: ["object", "null"],
    additionalProperties: { type: ["object", "null"], properties: { v: { type: ["number", "null"] } } },
  });
  const geo = ((properties.owner!.properties as Record<string, JsonMap>).address!.properties as Record<string, JsonMap>).geo!;
  assert.deepEqual((geo.properties as Record<string, JsonMap>).deep, { type: ["object", "null"] });
  assert.equal(inferOutputSchema([{ id: 1 }]), null);
  assert.equal(inferOutputSchema("text"), null);
});

test("verification results merge into the stored spec without touching other fields", () => {
  const stored = {
    headers: { "X-Version": "2" },
    tools: [
      { ...tool("list_pets", "GET", "/pets"), extra: "kept" },
      { ...tool("get_pet", "GET", "/pets/{petId}"), response: { kind: "json", outputSchema: { type: "object", properties: { id: {} } } } },
      tool("create_pet", "POST", "/pets"),
    ],
  };
  const verification = { status: "passed" as const, at: "2026-12-16T10:00:00.000Z", httpStatus: 200 };
  const merged = applyVerification(
    stored,
    new Map([
      ["list_pets", { verification, outputSchema: { type: "object", properties: { data: {} } } }],
      ["get_pet", { verification, outputSchema: { type: "object", properties: { other: {} } } }],
    ]),
  );
  const tools = merged.tools as JsonMap[];
  assert.deepEqual(merged.headers, { "X-Version": "2" });
  assert.equal(tools[0]!.extra, "kept");
  assert.deepEqual(tools[0]!.verification, verification);
  assert.deepEqual(tools[0]!.response, { outputSchema: { type: "object", properties: { data: {} } } });
  assert.deepEqual((tools[1]!.response as JsonMap).outputSchema, { type: "object", properties: { id: {} } });
  assert.equal(tools[2]!.verification, undefined);
});

test("the live sender uses the hosted runtime with auth, reads JSON answers, and sends no write requests", async () => {
  const requests: { method: string; url: string; auth: string }[] = [];
  const fetchImpl: McpFetch = async (url, init) => {
    requests.push({ method: init.method, url, auth: init.headers.Authorization ?? "" });
    const path = new URL(url).pathname;
    if (path === "/v1/pets") return Response.json({ data: [{ id: "p-1" }] });
    if (path === "/v1/pets/p-1") return Response.json({ id: "p-1", name: "Rex" });
    if (path === "/v1/pets/p-1/toys") return new Response("x".repeat(10), { headers: { "content-length": String(10_000_000) } });
    return new Response("missing", { status: 404 });
  };
  const token = ["tok", "en-123"].join("");
  const send = hostedSender(
    "https://api.example.com/v1",
    false,
    { tools: PETS },
    { headers: { Authorization: `Bearer ${token}` }, query: {} },
    fetchImpl,
  );
  const run = await runVerification(PETS, send, { allowReadPosts: false });
  assert.deepEqual(
    requests.map((request) => `${request.method} ${new URL(request.url).pathname}`),
    ["GET /v1/pets", "GET /v1/pets/p-1", "GET /v1/pets/p-1/toys"],
  );
  assert.ok(requests.every((request) => request.auth === `Bearer ${token}`));
  const byName = new Map(run.results.map((entry) => [entry.tool, entry]));
  assert.equal(byName.get("get_pet")!.inferred, true);
  assert.equal(byName.get("list_toys")!.status, "passed");
  assert.equal(byName.get("list_toys")!.inferred, false);
  assert.equal(byName.get("get_toy")!.skip, "args");
  assert.deepEqual(run.updates.get("get_pet")!.outputSchema, {
    type: "object",
    properties: { id: { type: ["string", "null"] }, name: { type: ["string", "null"] } },
  });
});

test("the live sender refuses blocked addresses before any request", async () => {
  let fetched = 0;
  const fetchImpl: McpFetch = async () => {
    fetched += 1;
    return Response.json({});
  };
  const send = hostedSender("http://169.254.169.254", true, { tools: PETS }, { headers: {}, query: {} }, fetchImpl);
  const run = await runVerification([tool("list_pets", "GET", "/pets")], send, { allowReadPosts: false });
  assert.equal(fetched, 0);
  assert.equal(run.results[0]!.status, "failed");
  assert.equal(run.results[0]!.code, "MCP_URL_BLOCKED");
});
