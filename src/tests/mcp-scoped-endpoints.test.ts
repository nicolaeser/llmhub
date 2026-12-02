import { recordedPrisma } from "./support/recorded-prisma";
import assert from "node:assert/strict";
import test from "node:test";
import { MCP_PROTOCOL_VERSION } from "@/lib/mcp/client";
import { answerMcp, INVALID_PARAMS } from "@/lib/mcp/endpoint";
import { mcpEndpointPath, mcpMessagesPath } from "@/lib/mcp/endpoint-paths";
import { listMcpEndpoints, scopedMcpTools } from "@/lib/mcp/hub";
import { KB_MCP_INFO, KB_TOOL_COUNT, NO_KB_INSTRUCTIONS } from "@/lib/mcp/kb-endpoint";
import { MAX_SERVER_SLUG_LENGTH, serverSlug, uniqueSlugs } from "@/lib/mcp/server-slug";
import { plainToolName } from "@/lib/mcp/tool-names";
import type { JsonMap, Principal } from "@/types/gateway";
import type { McpEndpointScope } from "@/types/mcp";

const principal = {
  actor: "k",
  teamId: "",
  orgId: "org1",
  userId: "",
  memberId: "",
  models: [],
  routeLimits: {},
  key: { token_id: "key1", project_id: "", kind: "api", knowledge_store_ids: [] },
} as unknown as Principal;

function tokenPrincipal(storeIds: string[]): Principal {
  return { ...principal, key: { token_id: "key2", project_id: "", kind: "mcp", knowledge_store_ids: storeIds, mcp_server_ids: [] } } as unknown as Principal;
}

const META = {
  "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
};

function tool(name: string, action = "read") {
  return { name, title: name, description: `${name} tool`, inputSchema: { type: "object", properties: {} }, action };
}

function server(id: string, name: string, kind: string, tools: JsonMap[], description = "") {
  return {
    id,
    name,
    description,
    url: kind === "knowledge" ? "llmhub:knowledge" : "https://api.example.com/v1",
    authType: "none",
    authHeader: "",
    authSecret: "",
    oauthGrant: "authorization_code",
    oauthClientId: "",
    oauthScopes: "",
    transport: "streamable_http",
    protocolVersion: MCP_PROTOCOL_VERSION,
    kind,
    spec: kind === "knowledge" ? { storeIds: "all", maxResults: 5, allowRead: true } : { tools: [] },
    internal: false,
    enabled: true,
    global: true,
    globalAccess: "all",
    template: false,
    toolsRestricted: false,
    allowedTools: [],
    tools,
    toolActions: {},
    oauthLogin: null,
    installations: [],
    assignments: [],
  };
}

const PETS = server("pets", "Pets", "hosted", [tool("list_pets"), tool("ping")], "Pet store API.");
const PETS_TWIN = server("pets2", "Pets!", "hosted", [tool("adopt", "write")]);
const WEATHER = server("weather", "Knowledge", "hosted", [tool("get weather!"), tool("x".repeat(70))]);
const HANDBOOK = server("handbook", "Handbook", "knowledge", [tool("search_knowledge"), tool("list_knowledge_bases")], "Company handbook.");

function store(id: string, name: string, description = "", orgId = "org1") {
  return { id, name, description, orgId, projectId: null, memberId: null, userId: null, expiresAt: null };
}

const HANDBOOK_KB = store("vs_a", "Handbook", "Company handbook.");
const WIKI_KB = store("vs_b", "Team Wiki", "Engineering wiki.");
const FOREIGN_KB = store("vs_x", "Other company", "", "org2");

function idFilters(where: unknown): string[][] {
  if (!where || typeof where !== "object") return [];
  const node = where as { AND?: unknown[]; id?: { in?: string[] } };
  return [...(node.id?.in ? [node.id.in] : []), ...(node.AND ?? []).flatMap(idFilters)];
}

function catalog(rows: ReturnType<typeof server>[], stores: ReturnType<typeof store>[] = []) {
  recordedPrisma.reset({
    mcpServer: { findMany: () => rows },
    vectorStore: {
      findMany: (args: { where?: unknown }) => stores.filter((row) => idFilters(args.where).every((ids) => ids.includes(row.id))),
    },
  });
}

function serverLoads(): number {
  return recordedPrisma.called("mcpServer", "findMany").filter((call) => {
    const select = (call.args as { select?: JsonMap }).select;
    return Boolean(select && "assignments" in select);
  }).length;
}

async function tools(scope: McpEndpointScope) {
  const endpoint = await scopedMcpTools(principal, scope);
  assert.ok(endpoint);
  return endpoint;
}

async function names(scope: McpEndpointScope): Promise<string[]> {
  return ((await (await tools(scope)).list(AbortSignal.timeout(5_000))) as JsonMap[]).map((item) => String(item.name));
}

test("endpoint paths name the per-server, knowledge, and system endpoints", () => {
  assert.equal(mcpEndpointPath({ kind: "server", serverId: "abc/1" }), "/api/v1/mcp/abc%2F1");
  assert.equal(mcpMessagesPath({ kind: "server", serverId: "abc" }), "/api/v1/mcp/abc/messages");
  assert.equal(mcpEndpointPath({ kind: "kb" }), "/api/v1/mcpkb");
  assert.equal(mcpEndpointPath({ kind: "kb", storeId: "vs_1" }), "/api/v1/mcpkb/vs_1");
  assert.equal(mcpMessagesPath({ kind: "kb", storeId: "vs_1" }), "/api/v1/mcpkb/vs_1/messages");
  assert.equal(mcpEndpointPath({ kind: "system" }), "/api/v1/mcpsys");
});

test("server slugs are lowercase, bounded, and unique", () => {
  assert.equal(serverSlug("Pets Store API"), "pets-store-api");
  assert.equal(serverSlug("Ünïcode Tools"), "unicode-tools");
  assert.equal(serverSlug("!!!"), "server");
  assert.equal(serverSlug("a".repeat(60)).length, MAX_SERVER_SLUG_LENGTH);
  const slugs = uniqueSlugs(
    [
      { id: "b", name: "Pets" },
      { id: "a", name: "pets" },
      { id: "c", name: "Knowledge" },
      { id: "d", name: "x".repeat(40) },
      { id: "e", name: "x".repeat(41) },
    ],
    ["knowledge"],
  );
  assert.deepEqual(Object.fromEntries(slugs), {
    a: "pets-2",
    b: "pets",
    c: "knowledge-2",
    d: "x".repeat(MAX_SERVER_SLUG_LENGTH),
    e: `${"x".repeat(MAX_SERVER_SLUG_LENGTH - 2)}-2`,
  });
});

test("tool names stay as published unless a client could not accept them", () => {
  assert.equal(plainToolName("list_pets", "s"), "list_pets");
  const odd = plainToolName("get weather!", "s");
  assert.match(odd, /^get_weather_[0-9a-f]{8}$/);
  assert.match(plainToolName("x".repeat(70), "s"), /^[A-Za-z0-9_-]{1,64}$/);
  assert.notEqual(plainToolName("get weather!", "s"), plainToolName("get weather!", "t"));
});

test("a server endpoint lists only that server's tools under their own names and loads the catalog once", async () => {
  catalog([PETS, PETS_TWIN, WEATHER, HANDBOOK]);
  const endpoint = await tools({ kind: "server", serverId: "pets" });
  assert.deepEqual(endpoint.info, { name: "pets", title: "Pets", version: "1.0.0" });
  assert.equal(await endpoint.instructions?.(), "Pet store API.");
  const listed = (await endpoint.list(AbortSignal.timeout(5_000))) as JsonMap[];
  assert.deepEqual(
    listed.map((item) => item.name),
    ["list_pets", "ping"],
  );
  assert.deepEqual(listed[0]!.annotations, { readOnlyHint: true });
  await assert.rejects(endpoint.call("adopt", {}, AbortSignal.timeout(5_000)), { code: INVALID_PARAMS, message: "Unknown tool: adopt" });
  assert.equal(serverLoads(), 1);

  const twin = await tools({ kind: "server", serverId: "pets2" });
  assert.equal(twin.info.name, "pets-2");
  assert.deepEqual(await names({ kind: "server", serverId: "weather" }), [
    plainToolName("get weather!", "weather"),
    plainToolName("x".repeat(70), "weather"),
  ]);
  assert.equal((await tools({ kind: "server", serverId: "weather" })).info.name, "knowledge-2");
  assert.equal((await tools({ kind: "server", serverId: "handbook" })).info.name, "handbook");
});

test("unknown or unreachable servers get no endpoint", async () => {
  catalog([PETS]);
  assert.equal(await scopedMcpTools(principal, { kind: "server", serverId: "missing" }), null);
  assert.equal(await scopedMcpTools(principal, { kind: "server", serverId: "" }), null);
});

const KB_TOOLS = ["search_knowledge", "list_knowledge_bases", "read_document", "list_documents"];

test("a knowledge base endpoint serves one readable knowledge base under kb-<name>", async () => {
  catalog([PETS], [HANDBOOK_KB, WIKI_KB, FOREIGN_KB]);
  const single = await tools({ kind: "kb", storeId: "vs_a" });
  assert.deepEqual(single.info, { name: "kb-handbook", title: "Handbook", version: "1.0.0" });
  assert.equal(await single.instructions?.(), "Company handbook.");
  assert.deepEqual(await names({ kind: "kb", storeId: "vs_a" }), KB_TOOLS);
  await assert.rejects(single.call("ping", {}, AbortSignal.timeout(5_000)), { code: INVALID_PARAMS });

  assert.equal(await scopedMcpTools(principal, { kind: "kb", storeId: "vs_x" }), null);
  assert.equal(await scopedMcpTools(principal, { kind: "kb", storeId: "vs_missing" }), null);
});

test("the all-knowledge endpoint lists every readable knowledge base and explains an empty one", async () => {
  catalog([PETS], [HANDBOOK_KB, WIKI_KB, FOREIGN_KB]);
  const all = await tools({ kind: "kb" });
  assert.deepEqual(all.info, KB_MCP_INFO);
  assert.deepEqual(await names({ kind: "kb" }), KB_TOOLS);
  assert.equal(
    await all.instructions?.(),
    "Knowledge bases you can search:\n- Handbook (id vs_a): Company handbook.\n- Team Wiki (id vs_b): Engineering wiki.",
  );

  catalog([PETS]);
  const none = await tools({ kind: "kb" });
  assert.deepEqual(await none.list(AbortSignal.timeout(5_000)), []);
  assert.equal(await none.instructions?.(), NO_KB_INSTRUCTIONS);
});

test("MCP access tokens reach only the knowledge bases picked for them", async () => {
  catalog([PETS], [HANDBOOK_KB, WIKI_KB]);
  const token = tokenPrincipal(["vs_b"]);
  assert.equal(await scopedMcpTools(token, { kind: "kb", storeId: "vs_a" }), null);
  assert.equal((await scopedMcpTools(token, { kind: "kb", storeId: "vs_b" }))?.info.name, "kb-team-wiki");
  const all = await scopedMcpTools(token, { kind: "kb" });
  assert.equal(await all?.instructions?.(), "Knowledge bases you can search:\n- Team Wiki (id vs_b): Engineering wiki.");

  const none = await scopedMcpTools(tokenPrincipal([]), { kind: "kb" });
  assert.deepEqual(await none?.list(AbortSignal.timeout(5_000)), []);
  assert.equal(await scopedMcpTools(tokenPrincipal([]), { kind: "kb", storeId: "vs_a" }), null);
});

test("the hub resolver never serves the system endpoint", async () => {
  catalog([PETS]);
  assert.equal(await scopedMcpTools(principal, { kind: "system" }), null);
});

test("a token that reaches no knowledge base is told why in initialize and server/discover", async () => {
  catalog([]);
  const empty = await scopedMcpTools(principal, { kind: "kb" });
  assert.ok(empty);
  const legacy = await answerMcp(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
    new Headers(),
    empty,
    AbortSignal.timeout(5_000),
  );
  assert.equal(((legacy.body as JsonMap).result as JsonMap).instructions, NO_KB_INSTRUCTIONS);
  const modern = await answerMcp(
    { jsonrpc: "2.0", id: 2, method: "server/discover", params: { _meta: META } },
    new Headers({ "MCP-Protocol-Version": MCP_PROTOCOL_VERSION, "Mcp-Method": "server/discover" }),
    empty,
    AbortSignal.timeout(5_000),
  );
  assert.equal(((modern.body as JsonMap).result as JsonMap).instructions, NO_KB_INSTRUCTIONS);

  catalog([PETS]);
  const granted = await answerMcp(
    { jsonrpc: "2.0", id: 3, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
    new Headers(),
    await tools({ kind: "server", serverId: "pets" }),
    AbortSignal.timeout(5_000),
  );
  assert.equal(((granted.body as JsonMap).result as JsonMap).instructions, "Pet store API.");
});

test("discovery lists one entry per server and per readable knowledge base plus all knowledge bases", async () => {
  catalog([PETS, PETS_TWIN, WEATHER, HANDBOOK], [HANDBOOK_KB, WIKI_KB, FOREIGN_KB]);
  const list = await listMcpEndpoints(principal);
  assert.equal(list.object, "list");
  assert.deepEqual(list.data, [
    { id: "handbook", name: "handbook", title: "Handbook", description: "Company handbook.", tools: 2, path: "/api/v1/mcp/handbook" },
    { id: "weather", name: "knowledge-2", title: "Knowledge", description: "", tools: 2, path: "/api/v1/mcp/weather" },
    { id: "pets", name: "pets", title: "Pets", description: "Pet store API.", tools: 2, path: "/api/v1/mcp/pets" },
    { id: "pets2", name: "pets-2", title: "Pets!", description: "", tools: 1, path: "/api/v1/mcp/pets2" },
    { id: "vs_a", name: "kb-handbook", title: "Handbook", description: "Company handbook.", tools: KB_TOOL_COUNT, path: "/api/v1/mcpkb/vs_a" },
    { id: "vs_b", name: "kb-team-wiki", title: "Team Wiki", description: "Engineering wiki.", tools: KB_TOOL_COUNT, path: "/api/v1/mcpkb/vs_b" },
    { id: "knowledge", name: "knowledge", title: "Knowledge bases", description: "Handbook, Team Wiki", tools: KB_TOOL_COUNT, path: "/api/v1/mcpkb" },
  ]);

  catalog([PETS]);
  assert.deepEqual(
    (await listMcpEndpoints(principal)).data.map((entry) => entry.path),
    ["/api/v1/mcp/pets"],
  );
});
