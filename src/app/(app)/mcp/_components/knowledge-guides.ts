import { API_PREFIX } from "@/lib/gateway/api-paths";
import { envLines, gatewayUrls, type ConnectShell, type GuideCode } from "@/components/connect/connect-guides";
import { bearer, knowledgeEntries, MCP_KEY_VARIABLE, type KnowledgeStoreRef, type McpEntry, type McpField } from "./mcp-guides";

export const STORE_PLACEHOLDER = "vs_…";
const KNOWLEDGE_QUESTION = "What does our travel policy say about train tickets?";

export const KNOWLEDGE_CLIENTS = ["claudeCode", "codex", "openaiPython", "openaiNode", "mcpClient"] as const;

export type KnowledgeClient = (typeof KNOWLEDGE_CLIENTS)[number];

export type KnowledgeGuideValues = {
  origin: string;
  key: string;
  model: string;
  stores: readonly KnowledgeStoreRef[];
  shell: ConnectShell;
};

export type KnowledgeStep = { id: string; code?: GuideCode; fields?: McpField[] };

export type KnowledgeGuide = { steps: KnowledgeStep[]; notes: string[] };

export function knowledgeClient(id: string | null | undefined): KnowledgeClient {
  return KNOWLEDGE_CLIENTS.find((client) => client === id) ?? KNOWLEDGE_CLIENTS[0];
}

export function knowledgeClientShell(client: KnowledgeClient): boolean {
  return client === "codex" || client === "mcpClient";
}

function storeList(values: KnowledgeGuideValues): string[] {
  return values.stores.length ? values.stores.map((store) => store.id) : [STORE_PLACEHOLDER];
}

export function knowledgeGuideEntries(values: Pick<KnowledgeGuideValues, "origin" | "stores">): McpEntry[] {
  return knowledgeEntries(values.origin, values.stores);
}

function quotedList(ids: readonly string[]): string {
  return ids.map((id) => JSON.stringify(id)).join(", ");
}

function claudeCodeGuide(values: KnowledgeGuideValues): KnowledgeGuide {
  const lines = knowledgeGuideEntries(values).map(
    (entry) => `claude mcp add --transport http --scope user ${entry.name} ${entry.url} --header "Authorization: ${bearer(values.key)}"`,
  );
  return {
    steps: [
      { id: "gateway" },
      { id: "mcp", code: { text: lines.join("\n") } },
      { id: "ask", code: { text: `Search the knowledge base: ${KNOWLEDGE_QUESTION}` } },
    ],
    notes: ["either", "names"],
  };
}

function codexGuide(values: KnowledgeGuideValues): KnowledgeGuide {
  const config = knowledgeGuideEntries(values)
    .map((entry) => [`[mcp_servers.${entry.name}]`, `url = "${entry.url}"`, `bearer_token_env_var = "${MCP_KEY_VARIABLE}"`].join("\n"))
    .join("\n\n");
  return {
    steps: [
      { id: "config", code: { file: "~/.codex/config.toml", text: config } },
      { id: "key", code: { text: envLines([[MCP_KEY_VARIABLE, values.key]], values.shell) } },
      { id: "ask", code: { text: `codex "Search the knowledge base: ${KNOWLEDGE_QUESTION}"` } },
    ],
    notes: ["either", "persist"],
  };
}

function openaiPythonGuide(values: KnowledgeGuideValues): KnowledgeGuide {
  const urls = gatewayUrls(values.origin, "api");
  const stores = storeList(values);
  const responses = [
    "from openai import OpenAI",
    "",
    `client = OpenAI(base_url="${urls.openai}", api_key="${values.key}")`,
    "",
    "response = client.responses.create(",
    `    model="${values.model}",`,
    `    input="${KNOWLEDGE_QUESTION}",`,
    `    tools=[{"type": "file_search", "vector_store_ids": [${quotedList(stores)}]}],`,
    '    include=["file_search_call.results"],',
    ")",
    "print(response.output_text)",
    "",
    "for item in response.output:",
    '    if item.type == "file_search_call":',
    "        for result in item.results or []:",
    "            print(result.filename, round(result.score, 3))",
  ].join("\n");
  const search = [
    "results = client.vector_stores.search(",
    `    vector_store_id="${stores[0]}",`,
    '    query="travel policy train tickets",',
    "    max_num_results=5,",
    ")",
    "for hit in results.data:",
    "    print(hit.filename, round(hit.score, 3), hit.content[0].text[:200])",
  ].join("\n");
  return {
    steps: [
      { id: "install", code: { text: "pip install openai" } },
      { id: "responses", code: { file: "ask.py", text: responses } },
      { id: "search", code: { file: "search.py", text: search } },
    ],
    notes: ["readable", "chat"],
  };
}

function openaiNodeGuide(values: KnowledgeGuideValues): KnowledgeGuide {
  const urls = gatewayUrls(values.origin, "api");
  const stores = storeList(values);
  const responses = [
    'import OpenAI from "openai";',
    "",
    `const client = new OpenAI({ baseURL: "${urls.openai}", apiKey: "${values.key}" });`,
    "",
    "const response = await client.responses.create({",
    `  model: "${values.model}",`,
    `  input: "${KNOWLEDGE_QUESTION}",`,
    `  tools: [{ type: "file_search", vector_store_ids: [${quotedList(stores)}] }],`,
    '  include: ["file_search_call.results"],',
    "});",
    "console.log(response.output_text);",
    "",
    "for (const item of response.output) {",
    '  if (item.type !== "file_search_call") continue;',
    "  for (const result of item.results ?? []) console.log(result.filename, result.score);",
    "}",
  ].join("\n");
  const search = [
    `const results = await client.vectorStores.search("${stores[0]}", {`,
    '  query: "travel policy train tickets",',
    "  max_num_results: 5,",
    "});",
    "for (const hit of results.data) console.log(hit.filename, hit.score, hit.content[0]?.text.slice(0, 200));",
  ].join("\n");
  return {
    steps: [
      { id: "install", code: { text: "npm install openai" } },
      { id: "responses", code: { file: "ask.mjs", text: responses } },
      { id: "search", code: { file: "search.mjs", text: search } },
    ],
    notes: ["readable", "chat"],
  };
}

export function knowledgeCallRequest(values: KnowledgeGuideValues, toolName: string): string {
  const endpoint = knowledgeGuideEntries(values)[0]!.url;
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: toolName, arguments: { query: "travel policy train tickets" } },
  });
  if (values.shell === "windows") {
    return [
      `Invoke-RestMethod -Uri "${endpoint}" -Method Post \``,
      `  -Headers @{ Authorization = "${bearer(values.key)}"; "MCP-Protocol-Version" = "2025-06-18" } \``,
      `  -ContentType "application/json" -Body '${body}'`,
    ].join("\n");
  }
  return [
    `curl ${endpoint} \\`,
    `  -H "Authorization: ${bearer(values.key)}" \\`,
    '  -H "MCP-Protocol-Version: 2025-06-18" \\',
    '  -H "Content-Type: application/json" \\',
    `  -d '${body}'`,
  ].join("\n");
}

const MCP_CALL_TOOL_EXAMPLE = "search_knowledge";

function mcpClientGuide(values: KnowledgeGuideValues): KnowledgeGuide {
  const entries = knowledgeGuideEntries(values);
  const plural = entries.length > 1;
  return {
    steps: [
      {
        id: "fields",
        fields: [
          ...entries.flatMap((entry): McpField[] => [
            ...(plural ? [{ id: "name" as const, value: entry.name, entry: entry.name }] : []),
            { id: "url", value: entry.url, entry: entry.name },
          ]),
          { id: "header", value: "Authorization" },
          { id: "value", value: bearer(values.key) },
        ],
      },
      { id: "call", code: { text: knowledgeCallRequest(values, MCP_CALL_TOOL_EXAMPLE) } },
    ],
    notes: ["names", "structured"],
  };
}

const GUIDES: Record<KnowledgeClient, (values: KnowledgeGuideValues) => KnowledgeGuide> = {
  claudeCode: claudeCodeGuide,
  codex: codexGuide,
  openaiPython: openaiPythonGuide,
  openaiNode: openaiNodeGuide,
  mcpClient: mcpClientGuide,
};

export function knowledgeGuide(client: KnowledgeClient, values: KnowledgeGuideValues): KnowledgeGuide {
  return GUIDES[client](values);
}

export function vectorStoresUrl(origin: string): string {
  return `${origin}${API_PREFIX}/v1/vector_stores`;
}
