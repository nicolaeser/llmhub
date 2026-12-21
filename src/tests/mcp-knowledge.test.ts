import { recordedDb } from "./support/recorded-db";
import { matchesWhere } from "./support/db-match";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { ResponsesStreamEncoder } from "@/lib/gateway/protocols/responses-stream";
import { answerMcp, type McpEndpointTools } from "@/lib/mcp/endpoint";
import { carriesStructuredContent } from "@/lib/mcp/hub";
import { withChatHubInstruction } from "@/lib/mcp/instruction";
import { knowledgeToolNames } from "@/lib/mcp/knowledge-tool-names";
import {
  callKnowledge,
  knowledgeSpec,
  knowledgeStoresFor,
  knowledgeToolSpecs,
  MAX_KNOWLEDGE_OUTPUT_CHARS,
  MAX_PASSAGE_CHARS,
  searchOutput,
} from "@/lib/mcp/knowledge-tools";
import { mcpCallItem, responsesSink } from "@/lib/mcp/responses";
import { serverKindOf, serverRecord } from "@/lib/mcp/toolset";
import { FILE_SEARCH, FILE_SEARCH_BOUND, FILE_SEARCH_RESULTS, takeFileSearchTool, withFileSearchToolset } from "@/lib/rag/file-search-tool";
import { rankingOptions } from "@/lib/rag/rank";
import { GateError } from "@/lib/gateway/errors";
import type { JsonMap, Principal } from "@/types/gateway";
import type { McpBoundTool, McpToolset } from "@/types/mcp";
import type { FileSearchContext } from "@/types/rag";

function principal(input: Partial<Principal> = {}): Principal {
  return { actor: "k", teamId: "", orgId: "acme", userId: "", memberId: "", models: [], routeLimits: {}, ...input } as Principal;
}

const keyPrincipal = principal({ key: { token_id: "key_1", project_id: "proj_1", member_id: "", allowed_endpoints: [] } as never });

function passage(index: number, text: string): JsonMap {
  return {
    knowledge_base_id: "vs_a",
    knowledge_base_name: "Docs",
    document_id: `file_${index}`,
    filename: `doc-${index}.md`,
    title: `Doc ${index}`,
    source_url: index === 0 ? "https://docs.example/a" : null,
    score: 0.5,
    text,
  };
}

test("the knowledge spec keeps ids unique, clamps results, and reads all", () => {
  assert.deepEqual(knowledgeSpec({ storeIds: ["vs_a", "vs_a", "", 3, "vs_b"], maxResults: 99, allowRead: false }), {
    storeIds: ["vs_a", "vs_b"],
    maxResults: 20,
    allowRead: false,
  });
  assert.deepEqual(knowledgeSpec({ storeIds: "all" }), { storeIds: "all", maxResults: 8, allowRead: true });
  assert.deepEqual(knowledgeSpec(null), { storeIds: [], maxResults: 8, allowRead: true });
  assert.equal(serverKindOf("knowledge"), "knowledge");
  const record = serverRecord({
    id: "s",
    name: "docs",
    url: "llmhub:knowledge",
    authType: "none",
    authHeader: "",
    authSecret: "",
    internal: false,
    oauthGrant: "",
    oauthClientId: "",
    oauthScopes: "",
    transport: "",
    protocolVersion: "",
    kind: "knowledge",
    spec: { storeIds: ["vs_a"], maxResults: 4, allowRead: true },
  });
  assert.deepEqual([record.kind, record.knowledge], ["knowledge", { storeIds: ["vs_a"], maxResults: 4, allowRead: true }]);
});

test("knowledge tools are read-only objects with strict schemas, and reading is optional", () => {
  const tools = knowledgeToolSpecs({ storeIds: "all", maxResults: 6, allowRead: true });
  assert.deepEqual(
    tools.map((tool) => tool.name),
    knowledgeToolNames(true),
  );
  for (const tool of tools) {
    assert.equal(tool.action, "read");
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(tool.description.length > 20);
  }
  const search = tools[0]!.inputSchema.properties as Record<string, JsonMap>;
  assert.equal(search.max_results!.maximum, 6);
  assert.deepEqual(Object.keys(search), ["query", "queries", "knowledge_base_ids", "max_results", "filters"]);
  assert.deepEqual(
    knowledgeToolSpecs({ storeIds: "all", maxResults: 6, allowRead: false }).map((tool) => tool.name),
    ["search_knowledge", "list_knowledge_bases"],
  );
});

test("search output is citation friendly, structured, and capped", () => {
  const short = searchOutput([passage(0, "Trains are second class.")], ["trains"]);
  assert.equal(short.isError, false);
  assert.match(
    short.text,
    /<result index="1" knowledge_base="Docs" knowledge_base_id="vs_a" document_id="file_0" title="Doc 0" source="https:\/\/docs.example\/a" score="0.500">/,
  );
  assert.deepEqual((short.structured!.results as JsonMap[])[0]!.source_url, "https://docs.example/a");

  const big = "x".repeat(MAX_PASSAGE_CHARS);
  const many = searchOutput(
    Array.from({ length: 10 }, (_, i) => passage(i, big)),
    ["q"],
  );
  assert.ok(many.text.length <= MAX_KNOWLEDGE_OUTPUT_CHARS + 500, String(many.text.length));
  const kept = (many.structured!.results as JsonMap[]).length;
  assert.ok(kept < 10 && kept > 0);
  assert.match(many.text, new RegExp(`${10 - kept} more passages were left out`));
  assert.equal(searchOutput([], ["q"]).text, "No matching passages were found in the knowledge bases.");
});

test("knowledge calls refuse missing callers, unknown tools, and tools the spec turned off", async () => {
  const spec = { storeIds: "all" as const, maxResults: 4, allowRead: false };
  assert.deepEqual(await callKnowledge(spec, "search_knowledge", { query: "x" }, null), {
    text: "This tool needs a signed-in caller.",
    isError: true,
  });
  assert.equal((await callKnowledge(spec, "read_document", {}, keyPrincipal)).text, "Unknown tool read_document.");
  assert.equal((await callKnowledge(spec, "drop_table", {}, keyPrincipal)).isError, true);
  const denied = principal({ key: { token_id: "k", project_id: "p", member_id: "", allowed_endpoints: ["chat"] } as never });
  const refused = await callKnowledge(spec, "list_knowledge_bases", {}, denied);
  assert.deepEqual([refused.isError, /endpoint not allowed/.test(refused.text)], [true, true]);
  recordedDb.reset();
  const invalid = await callKnowledge(spec, "search_knowledge", { max_results: 3 }, keyPrincipal);
  assert.deepEqual([invalid.isError, /pass query or queries/.test(invalid.text)], [true, true]);
});

test("call-time store resolution intersects the spec with the caller's readable stores of its own company", async () => {
  recordedDb.reset({
    VectorStore: {
      all: () => [
        { id: "vs_a", orgId: "acme", name: "A" },
        { id: "vs_other", orgId: "globex", name: "Other company" },
      ],
    },
  });
  const now = new Date("2026-12-01T00:00:00Z");
  const rows = await knowledgeStoresFor({ storeIds: ["vs_a", "vs_other"], maxResults: 4, allowRead: true }, keyPrincipal, ["vs_a"], now);
  assert.deepEqual(
    rows.map((row) => row.id),
    ["vs_a"],
  );
  const where = recordedDb.called("VectorStore", "all")[0]!.where;
  const store = (change: JsonMap) => ({ id: "vs_a", orgId: "acme", projectId: null, memberId: null, userId: null, expiresAt: null, ...change });
  assert.equal(matchesWhere(store({ projectId: "proj_1" }), where), true);
  assert.equal(matchesWhere(store({}), where), true);
  assert.equal(matchesWhere(store({ expiresAt: new Date(now.getTime() + 1) }), where), true);
  assert.equal(matchesWhere(store({ projectId: "proj_2" }), where), false);
  assert.equal(matchesWhere(store({ memberId: "m1" }), where), false);
  assert.equal(matchesWhere(store({ orgId: "globex" }), where), false);
  assert.equal(matchesWhere(store({ expiresAt: now }), where), false);
  assert.equal(matchesWhere(store({ id: "vs_other" }), where), false);

  recordedDb.reset();
  const orphan = principal({ orgId: "" });
  assert.deepEqual(await knowledgeStoresFor({ storeIds: "all", maxResults: 4, allowRead: true }, orphan), []);
  assert.deepEqual(await knowledgeStoresFor({ storeIds: [], maxResults: 4, allowRead: true }, keyPrincipal), []);
  assert.equal(recordedDb.called("VectorStore").length, 0);

  recordedDb.reset({ VectorStore: { all: () => [{ id: "vs_c", orgId: "acme", name: "C" }] } });
  const companyOnly = principal({ orgId: "acme" });
  await knowledgeStoresFor({ storeIds: "all", maxResults: 4, allowRead: true }, companyOnly);
  const fallback = recordedDb.called("VectorStore", "all")[0]!.where;
  assert.equal(matchesWhere(store({ id: "vs_c" }), fallback), true);
  assert.equal(matchesWhere(store({ id: "vs_c", userId: "u1" }), fallback), false);
  assert.equal(matchesWhere(store({ id: "vs_c", projectId: "proj_1" }), fallback), false);
});

test("unknown knowledge base ids are reported without naming stores the caller cannot see", async () => {
  recordedDb.reset({ VectorStore: { all: () => [] } });
  const outcome = await callKnowledge(
    { storeIds: ["vs_secret"], maxResults: 4, allowRead: true },
    "search_knowledge",
    { query: "salaries", knowledge_base_ids: ["vs_secret"] },
    keyPrincipal,
  );
  assert.equal(outcome.isError, true);
  assert.match(outcome.text, /Knowledge base not found\. Unknown ids: vs_secret/);
});

test("structured content goes only to protocol eras that know it", async () => {
  assert.equal(carriesStructuredContent("2024-11-05"), false);
  assert.equal(carriesStructuredContent("2025-03-26"), false);
  assert.equal(carriesStructuredContent("2025-06-18"), true);
  assert.equal(carriesStructuredContent("2026-07-28"), true);
  const seen: string[] = [];
  const tools: McpEndpointTools = {
    info: { name: "t", version: "1" },
    list: async () => [],
    call: async (_name, _args, _signal, version = "") => {
      seen.push(version);
      return { content: [] };
    },
  };
  const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: {} } };
  const signal = new AbortController().signal;
  await answerMcp(call, new Headers(), tools, signal);
  await answerMcp(call, new Headers({ "mcp-protocol-version": "2025-06-18" }), tools, signal);
  await answerMcp([call], new Headers({ "mcp-protocol-version": "2025-11-25" }), tools, signal);
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
  await answerMcp(
    { ...call, params: { ...call.params, _meta: meta } },
    new Headers({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "x" }),
    tools,
    signal,
  );
  assert.deepEqual(seen, ["2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"]);
});

function searchContext(include: string[] | null): FileSearchContext {
  return {
    principal: keyPrincipal,
    model: "m",
    aliases: ["m"],
    outputGuard: null,
    tool: { vectorStoreIds: [], maxResults: 4, filters: null, ranking: rankingOptions(null), original: { type: FILE_SEARCH } },
    stores: [],
    include,
  };
}

const remoteBound: McpBoundTool = {
  name: "hub__docs__search_knowledge",
  serverId: "srv_1",
  serverName: "docs",
  tool: { name: "search_knowledge", title: "", description: "", inputSchema: { type: "object" }, action: "read" },
};

test("file_search joins the MCP toolset as one more server-side tool with its own Responses items", async () => {
  const delegated: string[] = [];
  let closed = 0;
  const inner: McpToolset = {
    tools: [remoteBound],
    byName: new Map([[remoteBound.name, remoteBound]]),
    executor: {
      call: async (bound) => {
        delegated.push(bound.name);
        return { text: "mcp result", isError: false };
      },
      timeoutMs: () => 1_000,
      close: async () => {
        closed++;
      },
    },
  };
  recordedDb.reset();
  const toolset = withFileSearchToolset(searchContext([FILE_SEARCH_RESULTS]), inner);
  assert.deepEqual([...toolset.byName.keys()], [remoteBound.name, FILE_SEARCH]);
  const signal = new AbortController().signal;
  const searched = await toolset.executor.call(FILE_SEARCH_BOUND, { queries: ["trains", " "] }, signal);
  assert.equal(searched.isError, false);
  assert.equal(searched.text, "No matching content was found in the attached files.");
  assert.deepEqual(
    [searched.item?.type, searched.item?.status, searched.item?.queries, searched.item?.results],
    ["file_search_call", "completed", ["trains"], []],
  );
  assert.deepEqual(await toolset.executor.call(remoteBound, {}, signal), { text: "mcp result", isError: false });
  assert.deepEqual(delegated, [remoteBound.name]);
  assert.equal(toolset.executor.timeoutMs(FILE_SEARCH_BOUND), 120_000);
  await toolset.executor.close();
  assert.equal(closed, 1);

  const record = { call: { id: "c1", name: FILE_SEARCH, arguments: "{}" }, bound: FILE_SEARCH_BOUND, outcome: searched, content: searched.text };
  assert.equal(mcpCallItem(record).type, "file_search_call");
  assert.equal(mcpCallItem({ ...record, bound: remoteBound, outcome: { text: "ok", isError: false } }).type, "mcp_call");

  const encoder = new ResponsesStreamEncoder({ id: "resp_1", object: "response", model: "m" }, [FILE_SEARCH_RESULTS]);
  const sink = responsesSink(encoder, async () => undefined);
  sink.start();
  const begun = sink.toolStart(record.call, FILE_SEARCH_BOUND);
  assert.ok(begun.events.some((event) => event.includes("response.file_search_call.searching")));
  const ended = sink.toolEnd(begun.index, record);
  assert.ok(ended.some((event) => event.includes("response.file_search_call.completed")));
  sink.finish();
  assert.equal((encoder.result().output as JsonMap[])[0]?.type, "file_search_call");
});

test("a toolset that holds only file_search adds no gateway MCP instruction", () => {
  const toolset = withFileSearchToolset(searchContext(null), null);
  const body = { model: "m", messages: [{ role: "user", content: "hi" }] };
  assert.deepEqual(withChatHubInstruction(body, toolset), body);
});

test("a chat-format function named file_search cannot shadow the hosted tool", () => {
  assert.throws(
    () =>
      takeFileSearchTool({
        tools: [
          { type: "file_search", vector_store_ids: ["vs_a"] },
          { type: "function", function: { name: FILE_SEARCH } },
        ],
      }),
    (err: unknown) => err instanceof GateError && err.status === 400,
  );
  const taken = takeFileSearchTool({
    tools: [
      { type: "file_search", vector_store_ids: ["vs_a"] },
      { type: "function", function: { name: "lookup" } },
    ],
  });
  assert.deepEqual(taken.tool?.vectorStoreIds, ["vs_a"]);
  assert.deepEqual(taken.body.tools, [{ type: "function", function: { name: "lookup" } }]);
});
