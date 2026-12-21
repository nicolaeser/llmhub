import assert from "node:assert/strict";
import { test } from "bun:test";
import { buildHostedRequest, callHosted, cleanToolName, mergeTools, readDraft, readPick, withoutSecrets } from "@/lib/mcp/hosted";
import { McpError } from "@/lib/mcp/errors";
import type { HostedTool, McpFetch } from "@/types/mcp";

const pet: HostedTool = {
  name: "get_pet",
  title: "Get pet",
  description: "Read one pet",
  action: "read",
  method: "GET",
  path: "/pets/{id}",
  query: [],
  inputSchema: { type: "object", properties: { id: { type: "string" }, limit: { type: "number" } } },
};

const fenced = `Here is the server.
\`\`\`json
{"name":"Pets","description":"Pet store","baseUrl":"https://api.example.com/v1","internal":false,"authType":"bearer","notes":"read only","tools":[
  {"name":"get_pet","title":"Get","description":"Read one","action":"read","method":"GET","path":"/pets/{id}","inputSchema":{"type":"object","properties":{}}},
  {"name":"bad-name","action":"read","method":"GET","path":"/nope"},
  {"name":"get_pet","action":"write","method":"POST","path":"/pets"}
]}
\`\`\``;

test("readDraft reads fenced JSON, repairs tool names, and adds path parameters", () => {
  const parsed = readDraft(fenced);
  assert.equal(parsed.cut, false);
  assert.equal(parsed.server?.name, "Pets");
  assert.deepEqual(
    parsed.tools.map((tool) => tool.name),
    ["get_pet", "bad_name", "get_pet_2"],
  );
  assert.deepEqual(parsed.tools[0]!.inputSchema.properties, { id: { type: "string" } });
  assert.deepEqual(parsed.tools[0]!.inputSchema.required, ["id"]);
  assert.equal(parsed.tools[2]!.method, "POST");
  assert.deepEqual(readDraft("not json"), { server: null, tools: [], cut: true });
  const empty = readDraft(
    '{"name":"Pets","baseUrl":"https://api.example.com","tools":[{"name":"x","action":"read","method":"HEAD","path":"/x"}]}',
  );
  assert.equal(empty.server?.name, "Pets");
  assert.deepEqual(empty.tools, []);
});

test("readDraft keeps the complete tools of an answer that stopped early", () => {
  const cut = `{"name":"Shop","description":"","baseUrl":"https://api.example.com/v2","authType":"apiKey","authHeader":"X-Key","tools":[
  {"name":"listOrders","action":"read","method":"get","path":"https://api.example.com/v2/orders?status={status}&limit=10"},
  {"name":"get-order","method":"GET","path":"/orders/:orderId"},
  {"name":"update_order","action":"write","method":"PATCH","path":"/orders/{order-id}","inputSchema":{"type":"object","properties":{"order-id":{"type":"string","description":"Order"},"note":{"type":"string"}}}},
  {"name":"delete_order","action":"delete","method":"DELETE","path":"/ord`;
  const parsed = readDraft(cut);
  assert.equal(parsed.cut, true);
  assert.equal(parsed.server?.authType, "header");
  assert.equal(parsed.server?.authHeader, "X-Key");
  assert.deepEqual(
    parsed.tools.map((tool) => [tool.name, tool.method, tool.path, tool.action]),
    [
      ["listOrders", "GET", "/orders", "read"],
      ["get_order", "GET", "/orders/{orderId}", "read"],
      ["update_order", "PATCH", "/orders/{order_id}", "write"],
    ],
  );
  assert.deepEqual(Object.keys(parsed.tools[0]!.inputSchema.properties as object), ["status", "limit"]);
  assert.deepEqual(parsed.tools[0]!.query, ["status", "limit"]);
  assert.deepEqual(parsed.tools[2]!.inputSchema.properties, {
    note: { type: "string" },
    order_id: { type: "string", description: "Order" },
  });
});

test("mergeTools skips repeated calls and renames clashing names", () => {
  const list = { ...pet, name: "list_pets", path: "/pets" };
  const merged = mergeTools([pet], [pet, list, { ...list, method: "POST", action: "write" }]);
  assert.deepEqual(
    merged.map((tool) => tool.name),
    ["get_pet", "list_pets", "list_pets_2"],
  );
  assert.equal(mergeTools([], [pet, list], 1).length, 1);
  assert.equal(cleanToolName("pets.list-all"), "pets_list_all");
  assert.equal(cleanToolName("2fa/reset"), "op_2fa_reset");
});

test("readPick keeps only known operation names", () => {
  const tools = [pet, { ...pet, name: "list_pets", path: "/pets" }];
  assert.deepEqual(readPick('{"keep":["list_pets","nope"]}', tools), ["list_pets"]);
  assert.equal(readPick('{"keep":[]}', tools), null);
  assert.equal(readPick("no", tools), null);
});

test("a hosted server accepts an access level with tool exceptions per target", async () => {
  const { hostedServerSchema } = await import("@/schemas/mcp");
  const parsed = hostedServerSchema.parse({
    name: "Pets",
    description: "",
    baseUrl: "https://api.example.com",
    internal: false,
    authType: "none",
    tools: [pet],
    defaultAccess: "read",
    assignments: [{ scope: "key", id: "key_1", access: "write", blockedTools: ["get_pet"] }],
  });
  assert.equal(parsed.assignments[0]?.scope, "key");
  assert.equal(parsed.assignments[0]?.access, "write");
  assert.deepEqual(parsed.assignments[0]?.blockedTools, ["get_pet"]);
  assert.deepEqual(parsed.assignments[0]?.extraTools, []);
  assert.equal(parsed.defaultAccess, "read");
  assert.equal(parsed.template, false);
  assert.equal(hostedServerSchema.safeParse({ ...parsed, assignments: [{ scope: "key", id: "key_1", access: "allow" }] }).success, false);
  const bare = hostedServerSchema.parse({
    name: "Pets",
    description: "",
    baseUrl: "https://api.example.com",
    internal: false,
    authType: "none",
    tools: [pet],
  });
  assert.equal(bare.defaultAccess, "none");
  assert.equal(bare.template, false);
  assert.deepEqual(bare.assignments, []);
  const keyed = { name: "Pets", description: "", baseUrl: "https://api.example.com", internal: false, authType: "bearer", tools: [pet] };
  assert.equal(hostedServerSchema.safeParse(keyed).success, false);
  assert.equal(hostedServerSchema.safeParse({ ...keyed, template: true }).success, true);
});

test("buildHostedRequest keeps the base path and sends the leftover fields", () => {
  const get = buildHostedRequest("https://api.example.com/v1/", pet, { id: "a/b", limit: 5, extra: "no" });
  assert.deepEqual(get, { url: "https://api.example.com/v1/pets/a%2Fb?limit=5", method: "GET" });
  const create: HostedTool = {
    ...pet,
    name: "create_pet",
    action: "write",
    method: "POST",
    path: "/pets",
    inputSchema: { type: "object", properties: { name: { type: "string" } } },
  };
  const post = buildHostedRequest("https://api.example.com/v1", create, { name: "Ada", extra: "no" });
  assert.deepEqual(post, { url: "https://api.example.com/v1/pets", method: "POST", body: '{"name":"Ada"}' });
  const tagged = buildHostedRequest(
    "https://api.example.com",
    { ...create, query: ["dryRun"], inputSchema: { type: "object", properties: { name: {}, dryRun: {} } } },
    { name: "Ada", dryRun: true },
  );
  assert.deepEqual(tagged, { url: "https://api.example.com/pets?dryRun=true", method: "POST", body: '{"name":"Ada"}' });
  assert.deepEqual(buildHostedRequest("https://api.example.com", { ...pet, path: "/pets/../admin" }, { id: "1" }), { error: "VALIDATION" });
});

test("callHosted sends the sealed header and refuses private addresses", async () => {
  const calls: { url: string; init: { method: string; headers: Record<string, string>; body?: string } }[] = [];
  const fetchImpl: McpFetch = async (url, init) => {
    calls.push({ url, init });
    return new Response('{"ok":true}', { status: 200 });
  };
  const ok = await callHosted(
    "https://api.example.com/v1",
    false,
    { tools: [pet] },
    "get_pet",
    { id: "7" },
    AbortSignal.timeout(1000),
    fetchImpl,
    { headers: { Authorization: "Bearer secret" }, query: {} },
  );
  assert.deepEqual(ok, { text: '{"ok":true}', isError: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://api.example.com/v1/pets/7");
  assert.equal(calls[0]!.init.method, "GET");
  assert.equal(calls[0]!.init.headers.Authorization, "Bearer secret");
  calls.length = 0;
  const blocked = await callHosted("https://127.0.0.1", false, { tools: [pet] }, "get_pet", { id: "1" }, AbortSignal.timeout(1000), fetchImpl, {
    headers: {},
    query: {},
  });
  assert.deepEqual(blocked, { text: "MCP_URL_BLOCKED", isError: true });
  assert.equal(calls.length, 0);
});

test("callHosted names why a host could not be reached", async () => {
  const failing =
    (err: unknown): McpFetch =>
    async () => {
      throw err;
    };
  const call = (fetchImpl: McpFetch) =>
    callHosted("https://api.example.com/v1", false, { tools: [pet] }, "get_pet", { id: "7" }, AbortSignal.timeout(1000), fetchImpl, {
      headers: {},
      query: {},
    });
  const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  assert.deepEqual(await call(failing(timeout)), { text: "MCP_TIMEOUT", isError: true });
  const dns = new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.example.com"), { code: "ENOTFOUND" }) });
  assert.deepEqual(await call(failing(dns)), { text: "MCP_DNS_FAILED", isError: true });
  const tls = new TypeError("fetch failed", { cause: Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }) });
  assert.deepEqual(await call(failing(tls)), { text: "MCP_TLS_FAILED", isError: true });
  const connect = new TypeError("fetch failed", {
    cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
  });
  assert.deepEqual(await call(failing(connect)), { text: "MCP_TIMEOUT", isError: true });
  const blocked = new TypeError("fetch failed", { cause: new McpError("MCP_URL_BLOCKED") });
  assert.deepEqual(await call(failing(blocked)), { text: "MCP_URL_BLOCKED", isError: true });
  const refused = new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
  assert.deepEqual(await call(failing(refused)), { text: "MCP_UNREACHABLE", isError: true });
});

test("hosted servers sign calls with basic credentials or an API key in the address", async () => {
  const { seal } = await import("@/lib/crypto");
  const { hostedAuth } = await import("@/lib/mcp/auth");
  const basic = hostedAuth({ authType: "basic", authHeader: "agent", authSecret: seal("pä:ss-SECRET") });
  assert.deepEqual(basic.query, {});
  assert.equal(Buffer.from(basic.headers.Authorization!.replace(/^Basic /, ""), "base64").toString("utf8"), "agent:pä:ss-SECRET");
  assert.deepEqual(hostedAuth({ authType: "query", authHeader: "api_key", authSecret: seal("k&y-SECRET") }), {
    headers: {},
    query: { api_key: "k&y-SECRET" },
  });
  assert.deepEqual(hostedAuth({ authType: "bearer", authHeader: "", authSecret: seal("tok") }), {
    headers: { Authorization: "Bearer tok" },
    query: {},
  });
  assert.deepEqual(hostedAuth({ authType: "query", authHeader: "api_key", authSecret: "" }), { headers: {}, query: {} });

  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl: McpFetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return new Response("[]", { status: 200 });
  };
  const search: HostedTool = {
    ...pet,
    name: "search_pets",
    path: "/pets",
    inputSchema: { type: "object", properties: { q: { type: "string" }, api_key: { type: "string" } } },
  };
  const keyed = hostedAuth({ authType: "query", authHeader: "api_key", authSecret: seal("k&y-SECRET") });
  const args = { q: "cat", api_key: "forged" };
  await callHosted("https://api.example.com/v1", false, { tools: [search] }, "search_pets", args, AbortSignal.timeout(1000), fetchImpl, keyed);
  const sent = new URL(calls[0]!.url);
  assert.equal(sent.pathname, "/v1/pets");
  assert.equal(sent.searchParams.get("q"), "cat");
  assert.deepEqual(sent.searchParams.getAll("api_key"), ["k&y-SECRET"]);
  assert.equal(calls[0]!.headers.Authorization, undefined);
  await callHosted("https://api.example.com/v1", false, { tools: [pet] }, "get_pet", { id: "7" }, AbortSignal.timeout(1000), fetchImpl, basic);
  assert.match(calls[1]!.headers.Authorization!, /^Basic /);
  assert.equal(calls[1]!.url, "https://api.example.com/v1/pets/7");
});

test("hosted calls hide the key when the API echoes it back", async () => {
  const { seal } = await import("@/lib/crypto");
  const { hostedAuth } = await import("@/lib/mcp/auth");
  const keyed = hostedAuth({ authType: "query", authHeader: "api_key", authSecret: seal("k&y-SECRET") });
  const echo: McpFetch = async (url) => new Response(`bad request: ${url}`, { status: 400 });
  const outcome = await callHosted(
    "https://api.example.com/v1",
    false,
    { tools: [pet] },
    "get_pet",
    { id: "7" },
    AbortSignal.timeout(1000),
    echo,
    keyed,
  );
  assert.equal(outcome.isError, true);
  assert.doesNotMatch(outcome.text, /SECRET/);
  assert.match(outcome.text, /api_key=\[redacted\]/);
  const bearer = hostedAuth({ authType: "bearer", authHeader: "", authSecret: seal("tok-SECRET-123") });
  assert.equal(withoutSecrets("got Bearer tok-SECRET-123 and tok-SECRET-123", bearer), "got [redacted] and [redacted]");
  assert.equal(withoutSecrets("short", hostedAuth({ authType: "query", authHeader: "k", authSecret: seal("ab") })), "short");
});

test("drafts and hosted servers accept basic and query logins with valid names", async () => {
  const { hostedServerSchema, mcpInstallationSchema, mcpServerInputSchema } = await import("@/schemas/mcp");
  const draft = readDraft('{"name":"Desk","baseUrl":"https://desk.example.com/api","authType":"basic","authHeader":"admin","tools":[]}');
  assert.equal(draft.server?.authType, "basic");
  assert.equal(draft.server?.authHeader, "");
  const keyed = readDraft('{"name":"Desk","baseUrl":"https://desk.example.com/api","authType":"apiKeyQuery","authHeader":"token","tools":[]}');
  assert.equal(keyed.server?.authType, "query");
  assert.equal(keyed.server?.authHeader, "token");
  const base = { name: "Desk", description: "", baseUrl: "https://desk.example.com", internal: false, tools: [pet], secret: "s" };
  const server = (change: Record<string, unknown>) => hostedServerSchema.safeParse({ ...base, ...change }).success;
  assert.equal(server({ authType: "basic", authHeader: "agent" }), true);
  assert.equal(server({ authType: "basic", authHeader: "" }), false);
  assert.equal(server({ authType: "basic", authHeader: "a:b" }), false);
  assert.equal(server({ authType: "query", authHeader: "api_key" }), true);
  assert.equal(server({ authType: "query", authHeader: "api key" }), false);
  assert.equal(server({ authType: "query", authHeader: "api_key", secret: "" }), false);
  const install = (change: Record<string, unknown>) =>
    mcpInstallationSchema.safeParse({ serverId: "s1", orgId: "o1", enabled: true, ...change }).success;
  assert.equal(install({ authType: "basic", authHeader: "agent", secret: "pw" }), true);
  assert.equal(install({ authType: "query", authHeader: "" }), true);
  assert.equal(install({ authType: "query", authHeader: "api key" }), false);
  const { installedAuthName } = await import("@/schemas/mcp");
  const offered = { authType: "query", authHeader: "api_key" };
  assert.equal(installedAuthName("query", "", offered), "api_key");
  assert.equal(installedAuthName("query", "token", offered), "token");
  assert.equal(installedAuthName("header", "", offered), "");
  assert.equal(installedAuthName("bearer", "token", offered), "");
  const remote = mcpServerInputSchema.safeParse({
    name: "Desk",
    description: "",
    url: "https://mcp.example.com/mcp",
    authType: "basic",
    authHeader: "agent",
    secret: "pw",
    internal: false,
    clearSecret: false,
    enabled: true,
    global: false,
    toolsRestricted: false,
    allowedTools: [],
  });
  assert.equal(remote.success, true);
  const { urlToken } = await import("@/schemas/mcp");
  assert.deepEqual(urlToken(" https://mcp.example.com/mcp?team=7&Token=abc%2B1 "), {
    name: "Token",
    value: "abc+1",
    url: "https://mcp.example.com/mcp?team=7",
  });
  assert.equal(urlToken("https://mcp.example.com/mcp?token=")?.name, undefined);
  assert.equal(urlToken("https://mcp.example.com/mcp?page=2"), null);
  assert.equal(urlToken("not a url"), null);
});
