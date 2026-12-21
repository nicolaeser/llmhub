import { MCP_ENDPOINT_PATH, MCP_KB_PATH, mcpEndpointPath } from "@/lib/mcp/endpoint-paths";
import { KB_ENTRY_NAME, kbServerName, uniqueSlugs } from "@/lib/mcp/server-slug";
import type { McpEndpointEntry } from "@/types/mcp";
import { envLines, json, type ConnectShell, type GuideCode } from "@/components/connect/connect-guides";

export const MCP_KEY_VARIABLE = "LLMHUB_API_KEY";
export const SERVER_PLACEHOLDER = "SERVER_ID";
const PLACEHOLDER_ENTRY_NAME = "mcp-server";
const MCP_OPT_OUT_HEADER = "X-LLMHub-MCP";
export const MCP_TOOLS_LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" } as const;

export const MCP_TOOLS = [
  { id: "claudeCode", shell: false },
  { id: "codex", shell: true },
  { id: "opencode", shell: false },
  { id: "cursor", shell: false },
  { id: "vscode", shell: false },
  { id: "claudeDesktop", shell: false },
  { id: "gemini", shell: false },
  { id: "other", shell: true },
] as const satisfies readonly { id: string; shell: boolean }[];

export const MCP_AUTH_MODES = ["key", "oauth"] as const;

export type McpTool = (typeof MCP_TOOLS)[number]["id"];
export type McpToolMeta = (typeof MCP_TOOLS)[number];
export type McpAuthMode = (typeof MCP_AUTH_MODES)[number];

export type McpEntry = { name: string; url: string; sse: string };

export type McpGuideValues = {
  origin: string;
  key: string;
  shell: ConnectShell;
  auth?: McpAuthMode;
  entries?: readonly McpEntry[];
};

export type McpField = { id: "name" | "url" | "header" | "value" | "sse"; value: string; entry?: string };

export type McpStep = { id: string; code?: GuideCode; fields?: McpField[] };

type McpNote = { id: string; args?: Record<string, string> };

export type McpGuide = { steps: McpStep[]; notes: McpNote[] };

type Setup = { values: McpGuideValues; entries: readonly McpEntry[]; oauth: boolean; plural: boolean };

export function mcpTool(id: string | null | undefined): McpToolMeta {
  return MCP_TOOLS.find((tool) => tool.id === id) ?? MCP_TOOLS[0];
}

export function mcpAuthMode(id: string | null | undefined): McpAuthMode {
  return id === "oauth" ? "oauth" : "key";
}

export function mcpDiscoveryUrl(origin: string): string {
  return `${origin}${MCP_ENDPOINT_PATH}`;
}

export function placeholderEntry(origin: string): McpEntry {
  return urlEntry(origin, PLACEHOLDER_ENTRY_NAME, `${MCP_ENDPOINT_PATH}/${SERVER_PLACEHOLDER}`);
}

export function serverEntry(origin: string, server: Pick<McpEndpointEntry, "name" | "path">): McpEntry {
  return urlEntry(origin, server.name, server.path);
}

export type KnowledgeStoreRef = { id: string; name: string };

export function isKnowledgeEntry(entry: Pick<McpEndpointEntry, "path">): boolean {
  return entry.path === MCP_KB_PATH || entry.path.startsWith(`${MCP_KB_PATH}/`);
}

function urlEntry(origin: string, name: string, path: string): McpEntry {
  return { name, url: `${origin}${path}`, sse: `${origin}${path}/sse` };
}

export function knowledgeEntry(origin: string): McpEntry {
  return urlEntry(origin, KB_ENTRY_NAME, MCP_KB_PATH);
}

export function knowledgeEntries(origin: string, stores: readonly KnowledgeStoreRef[]): McpEntry[] {
  if (!stores.length) return [knowledgeEntry(origin)];
  const names = uniqueSlugs(
    stores.map((store) => ({ id: store.id, name: kbServerName(store.name) })),
    [KB_ENTRY_NAME],
  );
  return stores.map((store) =>
    urlEntry(origin, names.get(store.id) ?? kbServerName(store.name), mcpEndpointPath({ kind: "kb", storeId: store.id })),
  );
}

export function bearer(key: string): string {
  return `Bearer ${key}`;
}

function remoteNeedsHttp(origin: string): boolean {
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  return url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

function setupOf(values: McpGuideValues): Setup {
  const entries = values.entries?.length ? values.entries : [placeholderEntry(values.origin)];
  return { values, entries, oauth: values.auth === "oauth", plural: entries.length > 1 };
}

function keyed<T>(entries: readonly McpEntry[], build: (entry: McpEntry) => T): Record<string, T> {
  return Object.fromEntries(entries.map((entry) => [entry.name, build(entry)]));
}

function tomlKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

function mcpToolsListRequest(values: McpGuideValues, url: string): string {
  const body = JSON.stringify(MCP_TOOLS_LIST);
  if (values.shell === "windows") {
    return [
      `Invoke-RestMethod -Uri "${url}" -Method Post \``,
      `  -Headers @{ Authorization = "${bearer(values.key)}" } \``,
      `  -ContentType "application/json" -Body '${body}'`,
    ].join("\n");
  }
  return [`curl ${url} \\`, `  -H "Authorization: ${bearer(values.key)}" \\`, '  -H "Content-Type: application/json" \\', `  -d '${body}'`].join(
    "\n",
  );
}

function claudeCodeGuide({ values, entries, oauth }: Setup): McpGuide {
  const header = oauth ? "" : ` --header "Authorization: ${bearer(values.key)}"`;
  const lines = entries.map((entry) => `claude mcp add --transport http --scope user ${entry.name} ${entry.url}${header}`);
  return {
    steps: [{ id: "add", code: { text: lines.join("\n") } }, ...(oauth ? [{ id: "signin" }] : [{ id: "verify" }]), { id: "check" }],
    notes: [
      { id: "twice", args: { setting: `"ANTHROPIC_CUSTOM_HEADERS": "${MCP_OPT_OUT_HEADER}: off"` } },
      { id: "remove", args: { command: entries.map((entry) => `claude mcp remove ${entry.name} --scope user`).join(" && ") } },
    ],
  };
}

function codexGuide({ values, entries, oauth }: Setup): McpGuide {
  const config = entries
    .map((entry) =>
      [`[mcp_servers.${tomlKey(entry.name)}]`, `url = "${entry.url}"`, ...(oauth ? [] : [`bearer_token_env_var = "${MCP_KEY_VARIABLE}"`])].join(
        "\n",
      ),
    )
    .join("\n\n");
  const login = entries.map((entry) => `codex mcp login ${entry.name}`).join("\n");
  return {
    steps: [
      { id: "config", code: { file: "~/.codex/config.toml", text: config } },
      oauth ? { id: "login", code: { text: login } } : { id: "key", code: { text: envLines([[MCP_KEY_VARIABLE, values.key]], values.shell) } },
      { id: "verify" },
      { id: "check" },
    ],
    notes: [
      { id: "twice", args: { setting: `http_headers = { "${MCP_OPT_OUT_HEADER}" = "off" }` } },
      ...(oauth ? [{ id: "headless" }] : [{ id: "persist" }]),
    ],
  };
}

function opencodeGuide({ values, entries, oauth }: Setup): McpGuide {
  const config = json({
    $schema: "https://opencode.ai/config.json",
    mcp: keyed(entries, (entry) => ({
      type: "remote",
      url: entry.url,
      enabled: true,
      ...(oauth ? {} : { oauth: false, headers: { Authorization: bearer(values.key) } }),
    })),
  });
  const auth = entries.map((entry) => `opencode mcp auth ${entry.name}`).join("\n");
  return {
    steps: [
      { id: "config", code: { file: "~/.config/opencode/opencode.json", text: config } },
      ...(oauth ? [{ id: "signin", code: { text: auth } }] : []),
      { id: "verify" },
      { id: "check" },
    ],
    notes: [{ id: "twice", args: { setting: `"headers": { "${MCP_OPT_OUT_HEADER}": "off" }` } }],
  };
}

function cursorGuide({ values, entries, oauth }: Setup): McpGuide {
  const config = json({
    mcpServers: keyed(entries, (entry) => (oauth ? { url: entry.url } : { url: entry.url, headers: { Authorization: bearer(values.key) } })),
  });
  return {
    steps: [
      { id: "config", code: { file: "~/.cursor/mcp.json", text: config } },
      ...(oauth ? [{ id: "signin" }] : []),
      { id: "verify" },
      { id: "check" },
    ],
    notes: [{ id: "project" }],
  };
}

function vscodeGuide({ values, entries, oauth }: Setup): McpGuide {
  const config = json({
    servers: keyed(entries, (entry) => ({
      type: "http",
      url: entry.url,
      ...(oauth ? {} : { headers: { Authorization: bearer(values.key) } }),
    })),
  });
  return {
    steps: [
      { id: "open" },
      { id: "config", code: { file: "mcp.json", text: config } },
      ...(oauth ? [{ id: "signin" }] : []),
      { id: "verify" },
      { id: "check" },
    ],
    notes: [{ id: "project" }],
  };
}

export function claudeDesktopMcpConfig(values: McpGuideValues, entries: readonly McpEntry[]): string {
  return json({
    mcpServers: keyed(entries, (entry) => ({
      command: "npx",
      args: [
        "-y",
        "mcp-remote",
        entry.url,
        ...(remoteNeedsHttp(values.origin) ? ["--allow-http"] : []),
        "--header",
        "Authorization:${LLMHUB_AUTH}",
      ],
      env: { LLMHUB_AUTH: bearer(values.key) },
    })),
  });
}

function claudeDesktopGuide({ values, entries, oauth }: Setup): McpGuide {
  if (oauth) {
    return {
      steps: [
        { id: "connectors" },
        {
          id: "connector",
          fields: entries.flatMap((entry) => [
            { id: "name" as const, value: entry.name, entry: entry.name },
            { id: "url" as const, value: entry.url, entry: entry.name },
          ]),
        },
        { id: "connect" },
        { id: "check" },
      ],
      notes: [{ id: "reachable" }],
    };
  }
  return {
    steps: [
      { id: "node" },
      { id: "open" },
      { id: "config", code: { file: "claude_desktop_config.json", text: claudeDesktopMcpConfig(values, entries) } },
      { id: "restart" },
      { id: "check" },
    ],
    notes: [{ id: "connectors" }, { id: "header" }],
  };
}

function geminiGuide({ values, entries, oauth }: Setup): McpGuide {
  const config = json({
    mcpServers: keyed(entries, (entry) =>
      oauth ? { httpUrl: entry.url } : { httpUrl: entry.url, headers: { Authorization: bearer(values.key) } },
    ),
  });
  return {
    steps: [
      { id: "config", code: { file: "~/.gemini/settings.json", text: config } },
      ...(oauth ? [{ id: "signin", code: { text: entries.map((entry) => `/mcp auth ${entry.name}`).join("\n") } }] : []),
      { id: "verify" },
      { id: "check" },
    ],
    notes: [],
  };
}

function otherGuide({ values, entries, oauth, plural }: Setup): McpGuide {
  const addresses: McpField[] = entries.flatMap((entry) => [
    ...(plural ? [{ id: "name" as const, value: entry.name, entry: entry.name }] : []),
    { id: "url" as const, value: entry.url, ...(plural ? { entry: entry.name } : {}) },
  ]);
  const header: McpField[] = oauth
    ? []
    : [
        { id: "header", value: "Authorization" },
        { id: "value", value: bearer(values.key) },
      ];
  return {
    steps: [
      { id: oauth ? "fieldsOauth" : "fields", fields: [...addresses, ...header] },
      ...(oauth ? [] : [{ id: "test", code: { text: mcpToolsListRequest(values, entries[0]!.url) } }]),
      { id: "sse", fields: entries.map((entry) => ({ id: "sse" as const, value: entry.sse, ...(plural ? { entry: entry.name } : {}) })) },
      { id: "check" },
    ],
    notes: [{ id: "versions" }, oauth ? { id: "oauth" } : { id: "noHeader" }],
  };
}

const GUIDES: Record<McpTool, (setup: Setup) => McpGuide> = {
  claudeCode: claudeCodeGuide,
  codex: codexGuide,
  opencode: opencodeGuide,
  cursor: cursorGuide,
  vscode: vscodeGuide,
  claudeDesktop: claudeDesktopGuide,
  gemini: geminiGuide,
  other: otherGuide,
};

export function mcpGuide(tool: McpTool, values: McpGuideValues): McpGuide {
  return GUIDES[tool](setupOf(values));
}

export const MCP_TOKEN_VARIABLE = "LLMHUB_MCP_TOKEN";

export const TOKEN_PLACEHOLDER = "sk-mcp-…";

export type McpSetupStepId =
  | "run"
  | "config"
  | "env"
  | "login"
  | "signin"
  | "verify"
  | "open"
  | "restart"
  | "connectors"
  | "connect"
  | "fields"
  | "test";

export type McpSetupStep = { id: McpSetupStepId; code?: GuideCode; fields?: McpField[] };

export type McpSetupValues = { origin: string; entry: McpEntry; auth: McpAuthMode; token: string; shell: ConnectShell };

type SetupInput = McpSetupValues & { oauth: boolean; secret: string };

function setupInput(values: McpSetupValues): SetupInput {
  return { ...values, oauth: values.auth === "oauth", secret: values.token.trim() || TOKEN_PLACEHOLDER };
}

function claudeCodeSetup({ entry, oauth, secret }: SetupInput): McpSetupStep[] {
  const header = oauth ? "" : ` --header "Authorization: ${bearer(secret)}"`;
  return [
    { id: "run", code: { text: `claude mcp add --transport http --scope user ${entry.name} ${entry.url}${header}` } },
    { id: oauth ? "signin" : "verify" },
  ];
}

function codexSetup({ entry, oauth, secret, shell }: SetupInput): McpSetupStep[] {
  const config = [
    `[mcp_servers.${tomlKey(entry.name)}]`,
    `url = "${entry.url}"`,
    ...(oauth ? [] : [`bearer_token_env_var = "${MCP_TOKEN_VARIABLE}"`]),
  ].join("\n");
  return [
    { id: "config", code: { file: "~/.codex/config.toml", text: config } },
    oauth
      ? { id: "login", code: { text: `codex mcp login ${entry.name}` } }
      : { id: "env", code: { text: envLines([[MCP_TOKEN_VARIABLE, secret]], shell) } },
    { id: "verify" },
  ];
}

function opencodeSetup({ entry, oauth, secret }: SetupInput): McpSetupStep[] {
  const config = json({
    $schema: "https://opencode.ai/config.json",
    mcp: {
      [entry.name]: {
        type: "remote",
        url: entry.url,
        enabled: true,
        ...(oauth ? {} : { oauth: false, headers: { Authorization: bearer(secret) } }),
      },
    },
  });
  return [
    { id: "config", code: { file: "~/.config/opencode/opencode.json", text: config } },
    oauth ? { id: "signin", code: { text: `opencode mcp auth ${entry.name}` } } : { id: "verify" },
  ];
}

function cursorSetup({ entry, oauth, secret }: SetupInput): McpSetupStep[] {
  const server = oauth ? { url: entry.url } : { url: entry.url, headers: { Authorization: bearer(secret) } };
  return [
    { id: "config", code: { file: "~/.cursor/mcp.json", text: json({ mcpServers: { [entry.name]: server } }) } },
    { id: oauth ? "signin" : "verify" },
  ];
}

function vscodeSetup({ entry, oauth, secret }: SetupInput): McpSetupStep[] {
  const server = { type: "http", url: entry.url, ...(oauth ? {} : { headers: { Authorization: bearer(secret) } }) };
  return [
    { id: "open" },
    { id: "config", code: { file: "mcp.json", text: json({ servers: { [entry.name]: server } }) } },
    { id: oauth ? "signin" : "verify" },
  ];
}

function claudeDesktopSetup({ origin, entry, oauth, secret, shell }: SetupInput): McpSetupStep[] {
  if (oauth) {
    return [
      { id: "connectors" },
      {
        id: "fields",
        fields: [
          { id: "name", value: entry.name },
          { id: "url", value: entry.url },
        ],
      },
      { id: "connect" },
    ];
  }
  return [
    { id: "open" },
    { id: "config", code: { file: "claude_desktop_config.json", text: claudeDesktopMcpConfig({ origin, key: secret, shell }, [entry]) } },
    { id: "restart" },
  ];
}

function geminiSetup({ entry, oauth, secret }: SetupInput): McpSetupStep[] {
  const server = oauth ? { httpUrl: entry.url } : { httpUrl: entry.url, headers: { Authorization: bearer(secret) } };
  return [
    { id: "config", code: { file: "~/.gemini/settings.json", text: json({ mcpServers: { [entry.name]: server } }) } },
    oauth ? { id: "signin", code: { text: `/mcp auth ${entry.name}` } } : { id: "verify" },
  ];
}

function otherSetup({ origin, entry, oauth, secret, shell }: SetupInput): McpSetupStep[] {
  if (oauth) return [{ id: "fields", fields: [{ id: "url", value: entry.url }] }, { id: "signin" }];
  return [
    {
      id: "fields",
      fields: [
        { id: "url", value: entry.url },
        { id: "header", value: "Authorization" },
        { id: "value", value: bearer(secret) },
      ],
    },
    { id: "test", code: { text: mcpToolsListRequest({ origin, key: secret, shell }, entry.url) } },
  ];
}

const SETUPS: Record<McpTool, (input: SetupInput) => McpSetupStep[]> = {
  claudeCode: claudeCodeSetup,
  codex: codexSetup,
  opencode: opencodeSetup,
  cursor: cursorSetup,
  vscode: vscodeSetup,
  claudeDesktop: claudeDesktopSetup,
  gemini: geminiSetup,
  other: otherSetup,
};

export function mcpSetup(tool: McpTool, values: McpSetupValues): McpSetupStep[] {
  return SETUPS[tool](setupInput(values));
}

export function setupUsesShell(tool: McpTool, auth: McpAuthMode): boolean {
  return auth === "key" && (tool === "codex" || tool === "other");
}
