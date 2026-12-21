import assert from "node:assert/strict";
import { test, afterAll, beforeAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { SESSION_COOKIE } from "@/lib/auth/cookie";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createSession } from "@/lib/auth/session";
import { stopLocalCatalogTasks } from "@/lib/gateway/catalog/catalog-tasks";
import { createKey } from "@/lib/keys/manage";
import { MCP_PROTOCOL_VERSION } from "@/lib/mcp/client";
import { createKnowledgeMcpServer, deleteMcpServer, loadMcpServerList, saveMcpAssignments, updateKnowledgeMcpServer } from "@/lib/mcp/servers";
import { loadMcpServers } from "@/lib/mcp/toolset";
import { createProvider } from "@/lib/providers/connections";
import { encodeTerms, termBag } from "@/lib/rag/lexical";
import { PLAYGROUND_SOURCES_OBJECT } from "@/lib/rag/playground-sources";
import { encodeVector, normalizeVector } from "@/lib/rag/vectors";
import { POST as chatCompletions } from "@/app/api/v1/chat/completions/route";
import { POST as serverMcp } from "@/app/api/v1/mcp/[serverId]/route";
import { POST as messages } from "@/app/api/v1/messages/route";
import { POST as responses } from "@/app/api/v1/responses/route";
import { POST as playground } from "@/app/internal-api/playground/chat/route";
import type { JsonMap } from "@/types/gateway";
import type { AuthenticatedSession } from "@/types/auth";
import type { McpChain } from "@/types/mcp";
import { closeDatabase, ownerSession, uniqueName } from "./support/database";
import { TestData } from "./support/fixtures";
import { cookies, setRequestHeaders } from "./support/next-request.mjs";

const UPSTREAM = "https://knowledge-upstream.test/v1";
let owner: AuthenticatedSession;
const data = new TestData();
const stem = uniqueName("kb");
const aliases = { chat: `${stem}-chat`, embed: `${stem}-embed` };
const upstream: { url: string; body: JsonMap | null }[] = [];
const ids = { orgA: "", orgB: "", projectA: "", projectOther: "", projectB: "", team: "", member: "", provider: "", docs: "", hr: "" };
const stores = {
  travel: `vs_${stem}_travel`,
  hr: `vs_${stem}_hr`,
  globex: `vs_${stem}_globex`,
  expired: `vs_${stem}_expired`,
  project: `vs_${stem}_project`,
};
const secrets = { a: "", b: "" };
const keyIds = { a: "", b: "" };
const names = { docs: `docs_${stem.slice(-6)}`, hr: `hr_${stem.slice(-6)}` };
let plan: string[] = [];

function vectorFor(text: string): number[] {
  const folded = text.toLowerCase();
  if (folded.includes("train")) return [1, 0.05, 0];
  if (folded.includes("salary")) return [0, 1, 0.05];
  return [0.05, 0, 1];
}

const TOOL_ARGUMENTS: Record<string, JsonMap> = {
  file_search: { queries: ["train tickets"] },
  search_knowledge: { query: "train tickets" },
  get_weather: { city: "Bern" },
};

function chatTurn(body: JsonMap | null): Response {
  const history = (body?.messages as JsonMap[] | undefined) ?? [];
  const offered = ((body?.tools as JsonMap[] | undefined) ?? []).map((tool) => String((tool.function as JsonMap | undefined)?.name ?? ""));
  const done = history.filter((message) => message.role === "tool").length;
  const wanted = plan[done];
  const name = wanted ? offered.find((tool) => tool === wanted || tool.endsWith(`__${wanted}`)) : undefined;
  const results = history.filter((message) => message.role === "tool").map((message) => String(message.content));
  const message = name
    ? {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: `call_${done}`,
            type: "function",
            function: { name, arguments: JSON.stringify(TOOL_ARGUMENTS[wanted!.split("__").pop()!] ?? {}) },
          },
        ],
      }
    : { role: "assistant", content: `answer: ${results.join(" | ").slice(0, 2000)}` };
  return Response.json({
    id: "chatcmpl-kb",
    object: "chat.completion",
    created: 1,
    model: "gpt-4o-mini",
    choices: [{ index: 0, message, finish_reason: name ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  });
}

function chatStream(body: JsonMap | null): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(controller) {
        const turn = (await chatTurn(body).json()) as JsonMap;
        const choice = (turn.choices as JsonMap[])[0]!;
        const message = choice.message as JsonMap;
        const delta = message.tool_calls
          ? { role: "assistant", tool_calls: (message.tool_calls as JsonMap[]).map((call, index) => ({ index, ...call })) }
          : { role: "assistant", content: message.content };
        const chunks = [
          {
            id: "chatcmpl-kb",
            object: "chat.completion.chunk",
            created: 1,
            model: "gpt-4o-mini",
            choices: [{ index: 0, delta, finish_reason: null }],
          },
          {
            id: "chatcmpl-kb",
            object: "chat.completion.chunk",
            created: 1,
            model: "gpt-4o-mini",
            choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }],
          },
          { id: "chatcmpl-kb", object: "chat.completion.chunk", created: 1, model: "gpt-4o-mini", choices: [], usage: turn.usage },
        ];
        for (const chunk of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  const body = typeof init?.body === "string" ? (JSON.parse(init.body) as JsonMap) : null;
  upstream.push({ url, body });
  if (url === `${UPSTREAM}/embeddings`) {
    const inputs = (Array.isArray(body?.input) ? body.input : [body?.input]).map(String);
    return Response.json({
      object: "list",
      data: inputs.map((text, index) => ({ object: "embedding", index, embedding: vectorFor(text) })),
      model: "text-embedding-3-small",
      usage: { prompt_tokens: inputs.length, total_tokens: inputs.length },
    });
  }
  if (url === `${UPSTREAM}/chat/completions`) return body?.stream === true ? chatStream(body) : chatTurn(body);
  return Response.json({ error: { message: "offline" } }, { status: 404 });
}) as typeof fetch;

async function seedStore(input: {
  id: string;
  name: string;
  orgId: string;
  projectId?: string;
  expiresAt?: Date;
  documents: { filename: string; title?: string; url?: string; chunks: string[] }[];
}) {
  await db.orm.public.VectorStore.create({
    id: input.id,
    name: input.name,
    orgId: input.orgId,
    projectId: input.projectId ?? null,
    embeddingModel: aliases.embed,
    dimensions: 3,
    expiresAt: input.expiresAt ?? null,
  });
  for (const doc of input.documents) {
    const object = await db.orm.public.StoredObject.create({ kind: "file", owner: stem, filename: doc.filename, purpose: "assistants" });
    await db.orm.public.VectorStoreFile.create({
      storeId: input.id,
      fileId: object.id,
      filename: doc.filename,
      title: doc.title ?? "",
      origin: doc.url ? "url" : "file",
      externalId: doc.url ?? "",
      status: "completed",
      chunkMaxTokens: 800,
      chunkOverlapTokens: 0,
      chunkCount: doc.chunks.length,
      indexedAt: new Date(),
    });
    await db.orm.public.VectorChunk.createAndCount(
      doc.chunks.map((text, position) => ({
        storeId: input.id,
        fileId: object.id,
        position,
        text,
        tokens: text.split(" ").length,
        embedding: new Uint8Array(encodeVector(normalizeVector(vectorFor(text)))),
        terms: new Uint8Array(encodeTerms(termBag(text))),
      })),
    );
  }
}

function bearer(secret: string, path: string, body: JsonMap, headers: Record<string, string> = {}): Request {
  return new Request(`http://hub.local${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

const MODERN_META = { "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": {} };

type KnowledgeServer = "docs" | "hr";

async function rpc(
  secret: string,
  server: KnowledgeServer,
  method: string,
  params: JsonMap,
  era: "2024-11-05" | "2025-06-18" | "modern",
): Promise<JsonMap> {
  const headers: Record<string, string> =
    era === "modern"
      ? {
          "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
          "Mcp-Method": method,
          ...(method === "tools/call" ? { "Mcp-Name": String(params.name) } : {}),
        }
      : era === "2025-06-18"
        ? { "MCP-Protocol-Version": era }
        : {};
  const serverId = ids[server];
  const res = await serverMcp(
    bearer(
      secret,
      `/api/v1/mcp/${serverId}`,
      { jsonrpc: "2.0", id: 1, method, params: era === "modern" ? { ...params, _meta: MODERN_META } : params },
      headers,
    ),
    { params: Promise.resolve({ serverId }) },
  );
  assert.equal(res.status, 200);
  const json = (await res.json()) as { result?: JsonMap; error?: JsonMap };
  assert.ok(json.result, JSON.stringify(json.error));
  return json.result;
}

async function toolNames(secret: string, server: KnowledgeServer, era: "2024-11-05" | "modern"): Promise<string[]> {
  const result = await rpc(secret, server, "tools/list", {}, era);
  return (result.tools as JsonMap[]).map((tool) => String(tool.name)).sort();
}

async function callTool(
  secret: string,
  server: KnowledgeServer,
  name: string,
  args: JsonMap,
  era: "2024-11-05" | "2025-06-18" | "modern" = "modern",
) {
  const result = await rpc(secret, server, "tools/call", { name, arguments: args }, era);
  const text = ((result.content as JsonMap[])[0]?.text as string) ?? "";
  return { text, isError: result.isError === true, structured: result.structuredContent as JsonMap | undefined };
}

beforeAll(async () => {
  owner = await ownerSession();
  const created = await runAsPrincipal(owner, () =>
    createProvider({ name: uniqueName("upstream"), kind: "openai_compat", baseUrl: UPSTREAM, apiKey: "sk-upstream" }),
  );
  stopLocalCatalogTasks();
  ids.provider = created.provider.id;
  await db.orm.public.ModelGroup.create({
    alias: aliases.chat,
    deployments: (relation) => relation.create([{ kind: "openai_compat", providerId: ids.provider, model: "gpt-4o-mini" }]),
  });
  await db.orm.public.ModelGroup.create({
    alias: aliases.embed,
    deployments: (relation) => relation.create([{ kind: "openai_compat", providerId: ids.provider, model: "text-embedding-3-small" }]),
  });
  const orgA = await data.org();
  const orgB = await data.org();
  ids.orgA = orgA.id;
  ids.orgB = orgB.id;
  ids.team = (await data.team(orgA.id)).id;
  ids.projectA = (await data.project(orgA.id, ids.team)).id;
  ids.projectOther = (await data.project(orgA.id)).id;
  ids.projectB = (await data.project(orgB.id)).id;
  ids.member = (await data.member(orgA.id, ids.team)).id;
  const keyA = await runAsPrincipal(owner, () => createKey({ alias: uniqueName("key"), projectId: ids.projectA }));
  const keyB = await runAsPrincipal(owner, () => createKey({ alias: uniqueName("key"), projectId: ids.projectB }));
  secrets.a = keyA.key.key;
  secrets.b = keyB.key.key;
  keyIds.a = keyA.key.token_id;
  keyIds.b = keyB.key.token_id;

  await seedStore({
    id: stores.travel,
    name: "Travel policy",
    orgId: orgA.id,
    documents: [
      {
        filename: "travel.md",
        title: "Travel policy",
        url: "https://intranet.example/travel",
        chunks: ["Train tickets: second class is reimbursed.", "Flights need approval from a manager."],
      },
    ],
  });
  await seedStore({
    id: stores.hr,
    name: "HR handbook",
    orgId: orgA.id,
    documents: [{ filename: "hr.md", chunks: ["Salary reviews happen in March."] }],
  });
  await seedStore({
    id: stores.globex,
    name: "Globex secrets",
    orgId: orgB.id,
    documents: [{ filename: "globex.md", chunks: ["Train secret of Globex: platform nine."] }],
  });
  await seedStore({
    id: stores.expired,
    name: "Old travel policy",
    orgId: orgA.id,
    expiresAt: new Date(Date.now() - 60_000),
    documents: [{ filename: "old.md", chunks: ["Train tickets: first class for everyone."] }],
  });
  await seedStore({
    id: stores.project,
    name: "Other project notes",
    orgId: orgA.id,
    projectId: ids.projectOther,
    documents: [{ filename: "notes.md", chunks: ["Train project notes for another team."] }],
  });

  const docs = await runAsPrincipal(owner, () =>
    createKnowledgeMcpServer({
      name: names.docs,
      description: "Travel documents",
      allStores: false,
      storeIds: [stores.travel, stores.globex, stores.project],
      maxResults: 5,
      allowRead: true,
    }),
  );
  ids.docs = docs.server.id;
  const hr = await runAsPrincipal(owner, () =>
    createKnowledgeMcpServer({ name: names.hr, allStores: false, storeIds: [stores.hr, stores.expired], maxResults: 3, allowRead: false }),
  );
  ids.hr = hr.server.id;
});

afterAll(async () => {
  stopLocalCatalogTasks();
  for (const id of [ids.docs, ids.hr]) if (id) await runAsPrincipal(owner, () => deleteMcpServer(id)).catch(() => undefined);
  const models = Object.values(aliases);
  await db.orm.public.VectorStore.where((row) => row.id.in(Object.values(stores))).deleteAndCount();
  await db.orm.public.StoredObject.where((row) => row.owner.in([stem, keyIds.a, keyIds.b])).deleteAndCount();
  await db.orm.public.StoredObject.where({ kind: "response" })
    .where((row) => row.owner.in([keyIds.a, keyIds.b]))
    .deleteAndCount();

  await db.orm.public.UsageDaily.where((row) => row.model.in(models)).deleteAndCount();
  await db.orm.public.RequestLog.where((row) => row.model.in(models)).deleteAndCount();
  await db.orm.public.SpendEvent.where((row) => row.model.in(models)).deleteAndCount();
  await db.orm.public.ModelGroup.where((row) => row.alias.in(models)).deleteAndCount();
  await db.orm.public.ProviderConnection.where({ id: ids.provider }).deleteAndCount();
  await data.cleanup();
  await db.orm.public.GatewayAuditLog.where({ actor: owner.user.id }).deleteAndCount();
  await db.orm.public.User.where({ id: owner.user.id }).deleteAndCount();
  await closeDatabase();
});

test("knowledge servers are created from the console with validated stores and read-only tools", async () => {
  const docs = (await runAsPrincipal(owner, () => loadMcpServerList())).servers.find((row) => row.id === ids.docs);
  assert.deepEqual(
    [docs?.kind, docs?.url, docs?.status, docs?.knowledge?.allStores, docs?.knowledge?.storeIds.length],
    ["knowledge", "", "connected", false, 3],
  );
  assert.deepEqual(
    docs?.tools.map((tool) => [tool.name, tool.action]),
    [
      ["search_knowledge", "read"],
      ["list_knowledge_bases", "read"],
      ["read_document", "read"],
      ["list_documents", "read"],
    ],
  );
  const list = await runAsPrincipal(owner, () => loadMcpServerList());
  assert.ok(list.knowledgeStores.some((store) => store.id === stores.globex));
  await assert.rejects(
    runAsPrincipal(owner, () => createKnowledgeMcpServer({ name: uniqueName("kb").slice(0, 40), allStores: false, storeIds: ["vs_missing"] })),
    (err: unknown) => err instanceof Error && err.message === "VALIDATION",
  );
});

test("assignments at company, team, project, person, and key level resolve the knowledge server", async () => {
  const chain = (input: Partial<McpChain>): McpChain => ({ orgId: "", teamId: "", projectId: "", memberId: "", keyId: "", ...input });
  const resolved = async (input: Partial<McpChain>) => (await loadMcpServers(chain(input))).servers.map((server) => server.serverName);
  const levels: [string, string, Partial<McpChain>][] = [
    ["org", ids.orgA, { orgId: ids.orgA }],
    ["team", ids.team, { teamId: ids.team }],
    ["project", ids.projectA, { projectId: ids.projectA }],
    ["member", ids.member, { memberId: ids.member }],
    ["key", keyIds.a, { keyId: keyIds.a }],
  ];
  for (const [scope, id, input] of levels) {
    await runAsPrincipal(owner, () =>
      saveMcpAssignments({ serverId: ids.docs, defaultAccess: "none", assignments: [{ scope, id, access: "read" }] }),
    );
    assert.deepEqual(await resolved(input), [names.docs], scope);
    assert.deepEqual(await resolved({ orgId: ids.orgB }), [], scope);
  }
  await runAsPrincipal(owner, () =>
    saveMcpAssignments({
      serverId: ids.docs,
      defaultAccess: "none",
      assignments: [
        { scope: "org", id: ids.orgA, access: "read" },
        { scope: "org", id: ids.orgB, access: "read" },
      ],
    }),
  );
  await runAsPrincipal(owner, () =>
    saveMcpAssignments({ serverId: ids.hr, defaultAccess: "none", assignments: [{ scope: "key", id: keyIds.a, access: "read" }] }),
  );
  const union = await resolved({ orgId: ids.orgA, projectId: ids.projectA, keyId: keyIds.a });
  assert.deepEqual(union, [names.docs, names.hr]);
});

test("each knowledge server endpoint lists its own tools in the oldest and newest protocol eras", async () => {
  const docs = ["list_documents", "list_knowledge_bases", "read_document", "search_knowledge"];
  const hr = ["list_knowledge_bases", "search_knowledge"];
  assert.deepEqual(await toolNames(secrets.a, "docs", "2024-11-05"), docs);
  assert.deepEqual(await toolNames(secrets.a, "docs", "modern"), docs);
  assert.deepEqual(await toolNames(secrets.a, "hr", "2024-11-05"), hr);
  assert.deepEqual(await toolNames(secrets.a, "hr", "modern"), hr);
  const modern = await rpc(secrets.a, "docs", "tools/list", {}, "modern");
  const search = (modern.tools as JsonMap[]).find((tool) => tool.name === "search_knowledge")!;
  assert.deepEqual(search.annotations, { readOnlyHint: true });
  assert.equal((search.inputSchema as JsonMap).type, "object");
  assert.deepEqual(await toolNames(secrets.b, "docs", "2024-11-05"), docs);
  const unreachable = await serverMcp(bearer(secrets.b, `/api/v1/mcp/${ids.hr}`, { jsonrpc: "2.0", id: 1, method: "tools/list" }), {
    params: Promise.resolve({ serverId: ids.hr }),
  });
  assert.equal(unreachable.status, 404);
});

test("each caller only ever sees the knowledge bases of its own company, and expired ones never", async () => {
  const listed = await callTool(secrets.a, "docs", "list_knowledge_bases", {});
  assert.equal(listed.isError, false, listed.text);
  assert.deepEqual(
    (listed.structured!.knowledge_bases as JsonMap[]).map((base) => [base.id, base.name, base.documents]),
    [[stores.travel, "Travel policy", 1]],
  );
  assert.doesNotMatch(listed.text, /Globex|Other project/);
  const hr = await callTool(secrets.a, "hr", "list_knowledge_bases", {});
  assert.deepEqual(
    (hr.structured!.knowledge_bases as JsonMap[]).map((base) => base.id),
    [stores.hr],
  );
  const fromB = await callTool(secrets.b, "docs", "list_knowledge_bases", {});
  assert.deepEqual(
    (fromB.structured!.knowledge_bases as JsonMap[]).map((base) => base.id),
    [stores.globex],
  );

  const probing = await callTool(secrets.a, "docs", "search_knowledge", { query: "train", knowledge_base_ids: [stores.globex] });
  assert.equal(probing.isError, true);
  assert.doesNotMatch(probing.text, /Globex secrets|platform nine/);
  const reading = await callTool(secrets.a, "docs", "list_documents", { knowledge_base_id: stores.project });
  assert.deepEqual([reading.isError, /Knowledge base not found/.test(reading.text)], [true, true]);
});

test("search_knowledge returns cited passages, bills the caller, and adds structured content only for newer eras", async () => {
  const modern = await callTool(secrets.a, "docs", "search_knowledge", { query: "train tickets" });
  assert.equal(modern.isError, false, modern.text);
  assert.doesNotMatch(modern.text, /Globex|platform nine|first class|another team/);
  const results = modern.structured?.results as JsonMap[];
  assert.ok(results.length >= 1);
  assert.deepEqual(
    [results[0]!.knowledge_base_id, results[0]!.knowledge_base_name, results[0]!.title, results[0]!.source_url, results[0]!.text],
    [stores.travel, "Travel policy", "Travel policy", "https://intranet.example/travel", "Train tickets: second class is reimbursed."],
  );
  assert.ok(results.every((result) => result.knowledge_base_id === stores.travel));
  assert.match(modern.text, /source="https:\/\/intranet\.example\/travel"/);

  const middle = await callTool(secrets.a, "docs", "search_knowledge", { queries: ["train tickets"] }, "2025-06-18");
  assert.ok(middle.structured);
  const oldest = await callTool(secrets.a, "docs", "search_knowledge", { query: "train tickets" }, "2024-11-05");
  assert.equal(oldest.isError, false);
  assert.equal(oldest.structured, undefined);
  assert.match(oldest.text, /Train tickets: second class/);

  const billed = await db.orm.public.RequestLog.where({ model: aliases.embed, keyId: keyIds.a }).all();
  assert.ok(billed.length >= 3);
  assert.ok(billed.every((row) => row.endpoint === "mcp:knowledge" && row.status === 200));

  const hr = await callTool(secrets.a, "hr", "search_knowledge", { query: "salary review", max_results: 10 });
  assert.equal(hr.isError, false, hr.text);
  const hrResults = hr.structured?.results as JsonMap[];
  assert.ok(hrResults.length >= 1 && hrResults.length <= 3);
  assert.ok(hrResults.every((result) => result.knowledge_base_id === stores.hr));
  const invalid = await callTool(secrets.a, "hr", "search_knowledge", { query: "salary", max_results: 0 });
  assert.deepEqual([invalid.isError, /Invalid arguments/.test(invalid.text)], [true, true]);
});

test("read_document pages through chunks and list_documents pages through documents", async () => {
  const listed = await callTool(secrets.a, "docs", "list_documents", { knowledge_base_id: stores.travel, limit: 1 });
  const documents = listed.structured?.documents as JsonMap[];
  assert.deepEqual([documents.length, documents[0]?.title, listed.structured?.next_offset], [1, "Travel policy", null]);
  const first = await callTool(secrets.a, "docs", "read_document", {
    knowledge_base_id: stores.travel,
    document_id: documents[0]!.id,
    limit: 1,
  });
  assert.deepEqual([first.structured?.returned, first.structured?.total_chunks, first.structured?.next_offset], [1, 2, 1]);
  assert.match(first.text, /More text follows: call read_document again with offset 1/);
  const second = await callTool(secrets.a, "docs", "read_document", {
    knowledge_base_id: stores.travel,
    document_id: documents[0]!.id,
    offset: 1,
  });
  assert.deepEqual([second.structured?.text, second.structured?.next_offset], ["Flights need approval from a manager.", null]);
  const missing = await callTool(secrets.a, "docs", "read_document", { knowledge_base_id: stores.travel, document_id: "file_missing" });
  assert.deepEqual([missing.isError, missing.text], [true, "Document not found in this knowledge base."]);
});

test("Responses runs file_search, a knowledge MCP tool, and hands a client function back in one request", async () => {
  plan = ["file_search", `${names.docs}__search_knowledge`, "get_weather"];
  const body = {
    model: aliases.chat,
    input: "Which train tickets are reimbursed, and what is the weather?",
    include: ["file_search_call.results"],
    tools: [
      { type: "file_search", vector_store_ids: [stores.travel] },
      {
        type: "function",
        name: "get_weather",
        description: "Weather",
        parameters: { type: "object", properties: { city: { type: "string" } } },
      },
    ],
  };
  const res = await responses(bearer(secrets.a, "/api/v1/responses", body));
  assert.equal(res.status, 200, await res.clone().text());
  const json = (await res.json()) as { output: JsonMap[] };
  const types = json.output.map((item) => item.type);
  assert.deepEqual(
    types.filter((type) => type !== "message"),
    ["file_search_call", "mcp_call", "function_call"],
  );
  const search = json.output.find((item) => item.type === "file_search_call")!;
  assert.deepEqual(
    [search.status, search.queries, (search.results as JsonMap[])[0]?.text],
    ["completed", ["train tickets"], "Train tickets: second class is reimbursed."],
  );
  const mcp = json.output.find((item) => item.type === "mcp_call")!;
  assert.deepEqual([mcp.server_label, mcp.name, mcp.status], [names.docs, "search_knowledge", "completed"]);
  assert.match(String(mcp.output), /Train tickets: second class/);
  assert.equal(json.output.find((item) => item.type === "function_call")?.name, "get_weather");

  const streamed = await responses(bearer(secrets.a, "/api/v1/responses", { ...body, stream: true }));
  assert.equal(streamed.status, 200);
  const events = await streamed.text();
  for (const event of [
    "response.file_search_call.searching",
    "response.file_search_call.completed",
    "response.mcp_call.completed",
    "response.completed",
  ]) {
    assert.ok(events.includes(`event: ${event}`), event);
  }
  assert.match(events, /"type":"function_call"[^}]*"name":"get_weather"/);
});

test("the messages loop injects knowledge tools and executes search_knowledge for Anthropic-format requests", async () => {
  plan = [`${names.docs}__search_knowledge`];
  upstream.length = 0;
  const res = await messages(
    bearer(secrets.a, "/api/v1/messages", {
      model: aliases.chat,
      max_tokens: 200,
      messages: [{ role: "user", content: "Which train tickets are reimbursed?" }],
    }),
  );
  assert.equal(res.status, 200, await res.clone().text());
  const json = (await res.json()) as { content: JsonMap[] };
  const text = json.content
    .filter((block) => block.type === "text")
    .map((block) => String(block.text))
    .join("");
  assert.match(text, /Train tickets: second class is reimbursed/);
  const offered = upstream.find((call) => call.url === `${UPSTREAM}/chat/completions`)?.body?.tools as JsonMap[];
  assert.ok(offered.some((tool) => (tool.function as JsonMap).name === `hub__${names.docs}__search_knowledge`));
  assert.ok(offered.some((tool) => (tool.function as JsonMap).name === `hub__${names.hr}__search_knowledge`));
});

test("chat completions accepts the file_search extension with the same readability rules", async () => {
  plan = ["file_search"];
  const ok = await chatCompletions(
    bearer(secrets.a, "/api/v1/chat/completions", {
      model: aliases.chat,
      messages: [{ role: "user", content: "Train tickets?" }],
      tools: [{ type: "file_search", vector_store_ids: [stores.travel] }],
    }),
  );
  assert.equal(ok.status, 200, await ok.clone().text());
  const answer = String(((await ok.json()) as { choices: { message: { content: string } }[] }).choices[0]?.message.content);
  assert.match(answer, /Train tickets: second class is reimbursed/);
  const foreign = await chatCompletions(
    bearer(secrets.a, "/api/v1/chat/completions", {
      model: aliases.chat,
      messages: [{ role: "user", content: "Train tickets?" }],
      tools: [{ type: "file_search", vector_store_ids: [stores.globex] }],
    }),
  );
  assert.equal(foreign.status, 404);
  const several = await chatCompletions(
    bearer(secrets.a, "/api/v1/chat/completions", {
      model: aliases.chat,
      n: 2,
      messages: [{ role: "user", content: "Train tickets?" }],
      tools: [{ type: "file_search", vector_store_ids: [stores.travel] }],
    }),
  );
  assert.equal(several.status, 400);
});

test("the playground searches only knowledge bases of the user's company and streams the sources", async () => {
  const role = await db.orm.public.Role.create({
    name: uniqueName("role"),
    permissions: [PERMISSIONS.PLAYGROUND_USE, PERMISSIONS.KNOWLEDGE_READ],
  });
  const bare = await db.orm.public.Role.create({ name: uniqueName("role"), permissions: [PERMISSIONS.PLAYGROUND_USE] });
  const user = await data.user({ orgId: ids.orgA });
  try {
    await db.orm.public.User.where({ id: user.id }).update({ roleId: role.id });
    const { cookie } = await createSession(user.id, "TOTP", { ipAddress: null, userAgent: null });
    setRequestHeaders({});
    (await cookies()).set(SESSION_COOKIE, cookie);
    const ask = (storeIds: string[]) =>
      playground(
        new Request("http://localhost:3000/internal-api/playground/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: aliases.chat,
            messages: [{ role: "user", content: "Train tickets?" }],
            tools: [{ type: "file_search", vector_store_ids: storeIds }],
          }),
        }),
      );
    plan = ["file_search"];
    const ok = await ask([stores.travel]);
    assert.equal(ok.status, 200, await ok.clone().text());
    const stream = await ok.text();
    const sources = stream
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)) as JsonMap)
      .find((chunk) => chunk.object === PLAYGROUND_SOURCES_OBJECT);
    assert.equal((sources!.results as JsonMap[])[0]?.text, "Train tickets: second class is reimbursed.");
    assert.match(stream, /second class is reimbursed/);
    assert.equal((await ask([stores.globex])).status, 404);
    await db.orm.public.User.where({ id: user.id }).update({ roleId: bare.id });
    assert.equal((await ask([stores.travel])).status, 403);
  } finally {
    await db.orm.public.RequestLog.where({ userId: user.id }).deleteAndCount();
    await db.orm.public.UsageDaily.where({ userId: user.id }).deleteAndCount();
    await db.orm.public.SpendEvent.where({ userId: user.id }).deleteAndCount();
    await db.orm.public.Session.where({ userId: user.id }).deleteAndCount();
    await db.orm.public.User.where({ id: user.id }).update({ roleId: null });
    await db.orm.public.Role.where((row) => row.id.in([role.id, bare.id])).deleteAndCount();
  }
});

test("switching a server to every readable store still stays inside the caller's company", async () => {
  await runAsPrincipal(owner, () =>
    updateKnowledgeMcpServer({ id: ids.docs, name: names.docs, allStores: true, maxResults: 5, allowRead: true }),
  );
  const listed = await callTool(secrets.a, "docs", "list_knowledge_bases", {});
  assert.deepEqual((listed.structured!.knowledge_bases as JsonMap[]).map((base) => base.id).sort(), [stores.hr, stores.travel].sort());
  const fromB = await callTool(secrets.b, "docs", "list_knowledge_bases", {});
  assert.deepEqual(
    (fromB.structured!.knowledge_bases as JsonMap[]).map((base) => base.id),
    [stores.globex],
  );
});

test("knowledge resources, prompts, and completion stay inside the caller's readable stores", async () => {
  const own = await rpc(secrets.a, "docs", "resources/list", {}, "2025-06-18");
  const listed = (own.resources as JsonMap[]).map((resource) => String(resource.uri));
  assert.deepEqual([...new Set(listed.map((uri) => uri.split("/")[2]))].sort(), [stores.hr, stores.travel].sort());
  const uris = listed.filter((uri) => uri.startsWith(`llmhub-kb://${stores.travel}/`));
  assert.equal(uris.length, 1);
  const fromB = await rpc(secrets.b, "docs", "resources/list", {}, "modern");
  const foreign = (fromB.resources as JsonMap[]).map((resource) => String(resource.uri));
  assert.equal(foreign.length, 1);
  assert.ok(foreign[0]!.startsWith(`llmhub-kb://${stores.globex}/`));
  assert.equal(fromB.cacheScope, "private");

  const read = await rpc(secrets.a, "docs", "resources/read", { uri: uris[0] }, "2025-06-18");
  assert.match(String((read.contents as JsonMap[])[0]!.text), /Train tickets: second class is reimbursed\.\n\nFlights need approval/);
  const probe = await serverMcp(
    bearer(secrets.a, `/api/v1/mcp/${ids.docs}`, { jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: foreign[0] } }),
    { params: Promise.resolve({ serverId: ids.docs }) },
  );
  const refused = (await probe.json()) as { error?: JsonMap };
  assert.equal(refused.error?.code, -32002);
  assert.doesNotMatch(JSON.stringify(refused), /platform nine/);

  const prompt = await rpc(
    secrets.a,
    "docs",
    "prompts/get",
    { name: "summarize_document", arguments: { knowledge_base_id: stores.travel, document_id: uris[0]!.split("/").pop() } },
    "2025-06-18",
  );
  assert.match(JSON.stringify(prompt.messages), /second class is reimbursed/);
  const completion = await rpc(
    secrets.a,
    "docs",
    "completion/complete",
    { ref: { type: "ref/prompt", name: "summarize_document" }, argument: { name: "knowledge_base_id", value: "" } },
    "2025-06-18",
  );
  assert.deepEqual([...((completion.completion as JsonMap).values as string[])].sort(), [stores.hr, stores.travel].sort());

  const hr = await rpc(
    secrets.a,
    "hr",
    "initialize",
    { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    "2024-11-05",
  );
  assert.equal((hr.capabilities as JsonMap).resources, undefined);
  assert.equal((hr.capabilities as JsonMap).prompts, undefined);
});
