import assert from "node:assert/strict";
import test from "node:test";
import {
  KNOWLEDGE_CLIENTS,
  knowledgeCallRequest,
  knowledgeClient,
  knowledgeGuide,
  STORE_PLACEHOLDER,
  type KnowledgeClient,
  type KnowledgeGuideValues,
} from "@/app/(app)/developer/_components/knowledge-guides";
import {
  mergeSources,
  parseSessions,
  readAssistantStream,
  requestMessages,
  withKnowledgeTool,
} from "@/app/(app)/developer/_components/chat-session";
import { PLAYGROUND_SOURCES_OBJECT } from "@/lib/rag/playground-sources";

const values: KnowledgeGuideValues = {
  origin: "https://hub.example",
  key: "sk-hub-test",
  model: "gpt-5.5",
  storeIds: ["vs_docs", "vs_hr"],
  shell: "posix",
};

function codeOf(client: KnowledgeClient, step: string, input = values): string {
  const found = knowledgeGuide(client, input).steps.find((item) => item.id === step);
  assert.ok(found?.code, `${client} has a ${step} snippet`);
  return found.code.text;
}

test("every knowledge client has a guide and unknown ids fall back to Claude Code", () => {
  for (const client of KNOWLEDGE_CLIENTS) assert.ok(knowledgeGuide(client, values).steps.length >= 2, client);
  assert.equal(knowledgeClient("aider"), "claudeCode");
  assert.equal(knowledgeClient("codex"), "codex");
});

test("MCP snippets point at the hub endpoint with the key", () => {
  assert.equal(
    codeOf("claudeCode", "mcp"),
    'claude mcp add --transport http --scope user llmhub https://hub.example/api/v1/mcp --header "Authorization: Bearer sk-hub-test"',
  );
  assert.equal(
    codeOf("codex", "config"),
    '[mcp_servers.llmhub]\nurl = "https://hub.example/api/v1/mcp"\nbearer_token_env_var = "LLMHUB_API_KEY"',
  );
  assert.equal(codeOf("codex", "key", { ...values, shell: "windows" }), '$env:LLMHUB_API_KEY = "sk-hub-test"');
  const fields = knowledgeGuide("mcpClient", values).steps.find((step) => step.id === "fields")?.fields;
  assert.deepEqual(fields?.map((field) => field.value), ["https://hub.example/api/v1/mcp", "Authorization", "Bearer sk-hub-test"]);
  const call = knowledgeCallRequest(values, "mcp__docs__search_knowledge");
  assert.match(call, /^curl https:\/\/hub\.example\/api\/v1\/mcp/);
  const body = JSON.parse(/-d '(.+)'$/m.exec(call)![1]!) as { method: string; params: { name: string } };
  assert.deepEqual([body.method, body.params.name], ["tools/call", "mcp__docs__search_knowledge"]);
});

test("OpenAI SDK snippets use file_search with the picked knowledge bases and the vector store search", () => {
  const python = codeOf("openaiPython", "responses");
  assert.match(python, /base_url="https:\/\/hub\.example\/api\/v1"/);
  assert.match(python, /tools=\[\{"type": "file_search", "vector_store_ids": \["vs_docs", "vs_hr"\]\}\]/);
  assert.match(python, /include=\["file_search_call\.results"\]/);
  assert.match(codeOf("openaiPython", "search"), /client\.vector_stores\.search\(\n {4}vector_store_id="vs_docs"/);
  const node = codeOf("openaiNode", "responses");
  assert.match(node, /baseURL: "https:\/\/hub\.example\/api\/v1"/);
  assert.match(node, /tools: \[\{ type: "file_search", vector_store_ids: \["vs_docs", "vs_hr"\] \}\]/);
  assert.match(codeOf("openaiNode", "search"), /client\.vectorStores\.search\("vs_docs"/);
  assert.ok(codeOf("openaiNode", "responses", { ...values, storeIds: [] }).includes(STORE_PLACEHOLDER));
});

test("the playground adds the knowledge tool, strips sources from requests, and collects streamed sources", async () => {
  assert.deepEqual(withKnowledgeTool(undefined, []), undefined);
  assert.deepEqual(withKnowledgeTool([{ type: "function" }], ["vs_a"]), [
    { type: "function" },
    { type: "file_search", vector_store_ids: ["vs_a"] },
  ]);
  const source = { file_id: "f1", filename: "a.md", score: 0.4, text: "alpha" };
  assert.deepEqual(requestMessages([{ role: "assistant", content: "hi", sources: [source] }]), [{ role: "assistant", content: "hi" }]);
  assert.deepEqual(
    mergeSources([source], [{ file_id: "f2", filename: "b.md", score: 0.9, text: "beta" }, { bogus: true }]).map((item) => item.file_id),
    ["f2", "f1"],
  );
  const stored = parseSessions(
    JSON.stringify([{ id: "s", updatedAt: 1, messages: [{ role: "assistant", content: "x", sources: [source, { nope: 1 }] }] }]),
  );
  assert.deepEqual(stored[0]?.messages[0]?.sources, [source]);

  const lines = [
    `data: ${JSON.stringify({ object: PLAYGROUND_SOURCES_OBJECT, results: [source] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: "Trains " } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: "are fine." } }] })}`,
    "data: [DONE]",
    "",
  ].join("\n");
  const found: unknown[] = [];
  const text = await readAssistantStream(new Response(lines), () => undefined, (sources) => found.push(sources));
  assert.equal(text, "Trains are fine.");
  assert.deepEqual(found, [[source]]);
});
