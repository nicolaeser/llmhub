import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  claudeDesktopMcpConfig,
  isKnowledgeEntry,
  knowledgeEntries,
  knowledgeEntry,
  MCP_TOOLS,
  mcpAuthMode,
  mcpDiscoveryUrl,
  MCP_TOKEN_VARIABLE,
  mcpGuide,
  mcpSetup,
  mcpTool,
  placeholderEntry,
  setupUsesShell,
  TOKEN_PLACEHOLDER,
  SERVER_PLACEHOLDER,
  serverEntry,
  type McpGuideValues,
} from "@/app/(app)/mcp/_components/mcp-guides";

const values: McpGuideValues = { origin: "https://hub.example", key: "sk-example", shell: "posix" };
const endpoint = "https://hub.example/api/v1/mcp";
const auth = { Authorization: `Bearer ${values.key}` };
const github = serverEntry(values.origin, { name: "github", path: "/api/v1/mcp/srv_gh" });
const docs = knowledgeEntry(values.origin);
const placeholder = placeholderEntry(values.origin);
const split: McpGuideValues = { ...values, entries: [github, docs] };
const oauth: McpGuideValues = { ...split, auth: "oauth" };

function codeOf(tool: (typeof MCP_TOOLS)[number]["id"], step: string, input = values): string {
  const found = mcpGuide(tool, input).steps.find((item) => item.id === step);
  assert.ok(found?.code, `${tool} has a ${step} snippet`);
  return found.code.text;
}

test("the hub MCP addresses sit under /api/v1/mcp, one per server, with discovery at the root", () => {
  assert.equal(mcpDiscoveryUrl(values.origin), endpoint);
  assert.deepEqual(placeholder, {
    name: "mcp-server",
    url: `${endpoint}/${SERVER_PLACEHOLDER}`,
    sse: `${endpoint}/${SERVER_PLACEHOLDER}/sse`,
  });
  assert.deepEqual(github, { name: "github", url: `${endpoint}/srv_gh`, sse: `${endpoint}/srv_gh/sse` });
  assert.deepEqual(docs, { name: "knowledge", url: "https://hub.example/api/v1/mcpkb", sse: "https://hub.example/api/v1/mcpkb/sse" });
});

test("knowledge entries are one per picked knowledge base, or one for all of them", () => {
  assert.deepEqual(knowledgeEntries(values.origin, []), [docs]);
  assert.deepEqual(
    knowledgeEntries(values.origin, [
      { id: "vs_a", name: "Product Docs" },
      { id: "vs_b", name: "product docs" },
      { id: "vs_c", name: "" },
    ]),
    [
      { name: "kb-product-docs", url: "https://hub.example/api/v1/mcpkb/vs_a", sse: "https://hub.example/api/v1/mcpkb/vs_a/sse" },
      { name: "kb-product-docs-2", url: "https://hub.example/api/v1/mcpkb/vs_b", sse: "https://hub.example/api/v1/mcpkb/vs_b/sse" },
      { name: "kb-knowledge", url: "https://hub.example/api/v1/mcpkb/vs_c", sse: "https://hub.example/api/v1/mcpkb/vs_c/sse" },
    ],
  );
  assert.equal(isKnowledgeEntry({ path: "/api/v1/mcpkb/vs_a" }), true);
  assert.equal(isKnowledgeEntry({ path: "/api/v1/mcpkb" }), true);
  assert.equal(isKnowledgeEntry({ path: "/api/v1/mcp/srv_gh" }), false);
  assert.equal(isKnowledgeEntry({ path: "/api/v1/mcpsys" }), false);
});

test("unknown tool ids and auth modes fall back to the defaults", () => {
  assert.equal(mcpTool("aider").id, "claudeCode");
  assert.equal(mcpTool(null).id, "claudeCode");
  assert.equal(mcpTool("gemini").id, "gemini");
  assert.equal(mcpAuthMode("oauth"), "oauth");
  assert.equal(mcpAuthMode("cookie"), "key");
  assert.equal(mcpAuthMode(undefined), "key");
});

test("Claude Code adds one user-scoped HTTP server per entry", () => {
  assert.equal(
    codeOf("claudeCode", "add"),
    `claude mcp add --transport http --scope user mcp-server ${placeholder.url} --header "Authorization: Bearer ${values.key}"`,
  );
  assert.equal(
    codeOf("claudeCode", "add", split),
    [
      `claude mcp add --transport http --scope user github ${github.url} --header "Authorization: Bearer ${values.key}"`,
      `claude mcp add --transport http --scope user knowledge ${docs.url} --header "Authorization: Bearer ${values.key}"`,
    ].join("\n"),
  );
  const notes = mcpGuide("claudeCode", split).notes;
  assert.equal(notes.find((note) => note.id === "twice")?.args?.setting, '"ANTHROPIC_CUSTOM_HEADERS": "X-LLMHub-MCP: off"');
  assert.equal(
    notes.find((note) => note.id === "remove")?.args?.command,
    "claude mcp remove github --scope user && claude mcp remove knowledge --scope user",
  );
});

test("Codex writes one table per entry and reads the key from LLMHUB_API_KEY", () => {
  assert.equal(codeOf("codex", "config"), `[mcp_servers.mcp-server]\nurl = "${placeholder.url}"\nbearer_token_env_var = "LLMHUB_API_KEY"`);
  assert.equal(
    codeOf("codex", "config", split),
    [
      `[mcp_servers.github]\nurl = "${github.url}"\nbearer_token_env_var = "LLMHUB_API_KEY"`,
      `[mcp_servers.knowledge]\nurl = "${docs.url}"\nbearer_token_env_var = "LLMHUB_API_KEY"`,
    ].join("\n\n"),
  );
  assert.equal(codeOf("codex", "key"), `export LLMHUB_API_KEY="${values.key}"`);
  assert.equal(codeOf("codex", "key", { ...values, shell: "windows" }), `$env:LLMHUB_API_KEY = "${values.key}"`);
  assert.ok(mcpGuide("codex", values).notes.some((note) => note.id === "persist"));
});

test("JSON configs carry one entry per server in each client's shape", () => {
  assert.deepEqual(JSON.parse(codeOf("opencode", "config")).mcp["mcp-server"], {
    type: "remote",
    url: placeholder.url,
    enabled: true,
    oauth: false,
    headers: auth,
  });
  assert.deepEqual(JSON.parse(codeOf("cursor", "config", split)), {
    mcpServers: { github: { url: github.url, headers: auth }, knowledge: { url: docs.url, headers: auth } },
  });
  assert.deepEqual(JSON.parse(codeOf("vscode", "config", split)), {
    servers: { github: { type: "http", url: github.url, headers: auth }, knowledge: { type: "http", url: docs.url, headers: auth } },
  });
  assert.deepEqual(JSON.parse(codeOf("gemini", "config", split)), {
    mcpServers: { github: { httpUrl: github.url, headers: auth }, knowledge: { httpUrl: docs.url, headers: auth } },
  });
});

test("browser sign-in snippets never contain the key and add each client's sign-in step", () => {
  for (const tool of MCP_TOOLS) {
    const guide = mcpGuide(tool.id, oauth);
    const text = JSON.stringify(guide);
    assert.ok(!text.includes(values.key), `${tool.id} leaks the key`);
    assert.ok(!text.includes("Authorization"), `${tool.id} still sends a header`);
  }
  assert.equal(
    codeOf("claudeCode", "add", oauth),
    `claude mcp add --transport http --scope user github ${github.url}\nclaude mcp add --transport http --scope user knowledge ${docs.url}`,
  );
  assert.ok(mcpGuide("claudeCode", oauth).steps.some((step) => step.id === "signin"));
  assert.equal(codeOf("codex", "config", oauth), `[mcp_servers.github]\nurl = "${github.url}"\n\n[mcp_servers.knowledge]\nurl = "${docs.url}"`);
  assert.equal(codeOf("codex", "login", oauth), "codex mcp login github\ncodex mcp login knowledge");
  assert.deepEqual(JSON.parse(codeOf("opencode", "config", oauth)).mcp.github, { type: "remote", url: github.url, enabled: true });
  assert.equal(codeOf("opencode", "signin", oauth), "opencode mcp auth github\nopencode mcp auth knowledge");
  assert.deepEqual(JSON.parse(codeOf("cursor", "config", oauth)).mcpServers.github, { url: github.url });
  assert.deepEqual(JSON.parse(codeOf("vscode", "config", oauth)).servers.github, { type: "http", url: github.url });
  assert.equal(codeOf("gemini", "signin", oauth), "/mcp auth github\n/mcp auth knowledge");
  const connector = mcpGuide("claudeDesktop", oauth).steps.find((step) => step.id === "connector");
  assert.deepEqual(connector?.fields, [
    { id: "name", value: "github", entry: "github" },
    { id: "url", value: github.url, entry: "github" },
    { id: "name", value: "knowledge", entry: "knowledge" },
    { id: "url", value: docs.url, entry: "knowledge" },
  ]);
});

test("Claude Desktop bridges each entry through mcp-remote and allows plain HTTP only off localhost", () => {
  const config = JSON.parse(codeOf("claudeDesktop", "config")).mcpServers["mcp-server"];
  assert.equal(config.command, "npx");
  assert.deepEqual(config.args, ["-y", "mcp-remote", placeholder.url, "--header", "Authorization:${LLMHUB_AUTH}"]);
  assert.deepEqual(config.env, { LLMHUB_AUTH: `Bearer ${values.key}` });
  assert.deepEqual(Object.keys(JSON.parse(codeOf("claudeDesktop", "config", split)).mcpServers), ["github", "knowledge"]);

  const lan = { ...values, origin: "http://10.0.0.5:3000" };
  assert.ok(JSON.parse(claudeDesktopMcpConfig(lan, [github])).mcpServers.github.args.includes("--allow-http"));
  const local = { ...values, origin: "http://localhost:3000" };
  assert.ok(!JSON.parse(claudeDesktopMcpConfig(local, [github])).mcpServers.github.args.includes("--allow-http"));
});

test("the generic guide lists the header, the SSE fallback, and a tools/list check per shell", () => {
  const guide = mcpGuide("other", values);
  assert.deepEqual(guide.steps.find((step) => step.id === "fields")?.fields, [
    { id: "url", value: placeholder.url },
    { id: "header", value: "Authorization" },
    { id: "value", value: `Bearer ${values.key}` },
  ]);
  assert.deepEqual(guide.steps.find((step) => step.id === "sse")?.fields, [{ id: "sse", value: placeholder.sse }]);
  const posix = codeOf("other", "test");
  assert.match(posix, /^curl https:\/\/hub\.example\/api\/v1\/mcp\/SERVER_ID \\/);
  assert.match(posix, /-d '\{"jsonrpc":"2\.0","id":1,"method":"tools\/list"\}'/);
  const windows = codeOf("other", "test", { ...values, shell: "windows" });
  assert.match(windows, /^Invoke-RestMethod -Uri "https:\/\/hub\.example\/api\/v1\/mcp\/SERVER_ID" -Method Post/);
  assert.ok(windows.includes(`Authorization = "Bearer ${values.key}"`));

  const several = mcpGuide("other", split).steps.find((step) => step.id === "fields")?.fields;
  assert.deepEqual(several?.slice(0, 2), [
    { id: "name", value: "github", entry: "github" },
    { id: "url", value: github.url, entry: "github" },
  ]);
});

test("every MCP tool guide ends with the shared check step in both auth modes", () => {
  for (const tool of MCP_TOOLS) {
    for (const input of [values, split, oauth]) {
      assert.equal(mcpGuide(tool.id, input).steps.at(-1)?.id, "check", tool.id);
    }
  }
});

const one = serverEntry(values.origin, { name: "github", path: "/api/v1/mcp/srv_gh" });
const setupOf = (tool: (typeof MCP_TOOLS)[number]["id"], auth: "key" | "oauth", token = "sk-mcp-secret") =>
  mcpSetup(tool, { origin: values.origin, entry: one, auth, token, shell: "posix" });

test("the connect drawer shows at most three steps for every tool and sign-in", () => {
  for (const tool of MCP_TOOLS) {
    for (const auth of ["key", "oauth"] as const) {
      const steps = setupOf(tool.id, auth);
      assert.ok(steps.length >= 2 && steps.length <= 3, `${tool.id} ${auth}`);
      const text = JSON.stringify(steps);
      assert.ok(text.includes(one.url), `${tool.id} ${auth} names the address`);
      if (auth === "oauth") assert.ok(!text.includes("sk-mcp-secret") && !text.includes("Authorization"), `${tool.id} oauth has no secret`);
    }
  }
});

test("token setups carry the token, or the placeholder until one exists", () => {
  assert.equal(
    setupOf("claudeCode", "key")[0]?.code?.text,
    `claude mcp add --transport http --scope user github ${one.url} --header "Authorization: Bearer sk-mcp-secret"`,
  );
  assert.equal(setupOf("claudeCode", "oauth")[0]?.code?.text, `claude mcp add --transport http --scope user github ${one.url}`);
  assert.ok(setupOf("cursor", "key", " ")[0]?.code?.text.includes(`Bearer ${TOKEN_PLACEHOLDER}`));
  const codex = setupOf("codex", "key");
  assert.equal(codex[0]?.code?.text, `[mcp_servers.github]\nurl = "${one.url}"\nbearer_token_env_var = "${MCP_TOKEN_VARIABLE}"`);
  assert.equal(codex[1]?.code?.text, `export ${MCP_TOKEN_VARIABLE}="sk-mcp-secret"`);
  assert.equal(setupOf("codex", "oauth")[1]?.code?.text, "codex mcp login github");
  assert.deepEqual(setupOf("claudeDesktop", "oauth")[1]?.fields, [
    { id: "name", value: "github" },
    { id: "url", value: one.url },
  ]);
  assert.deepEqual(
    setupOf("other", "key")[0]?.fields?.map((field) => field.value),
    [one.url, "Authorization", "Bearer sk-mcp-secret"],
  );
  assert.equal(setupUsesShell("codex", "key"), true);
  assert.equal(setupUsesShell("codex", "oauth"), false);
  assert.equal(setupUsesShell("cursor", "key"), false);
});
