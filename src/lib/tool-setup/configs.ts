import {
  MCP_OPT_OUT_HEADER,
  SETUP_KEY_PLACEHOLDER,
  SETUP_MODEL_PLACEHOLDER,
  SETUP_TOKEN_PLACEHOLDER,
  setupGatewayUrls,
  type SetupMcpEntry,
  type SetupPlan,
} from "./manifest";

export type ToolConfigFile = {
  id: string;
  fileName: string;
  mimeType: string;
  content: string;
  targetPath: string;
  windowsTargetPath?: string;
};

const CLAUDE_TIERS = ["opus", "sonnet", "haiku", "fable"] as const;
const CLAUDE_TIER_ID = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?$/;
const CODEX_API_KEY_ENV = "LLMHUB_API_KEY";
const CODEX_MCP_TOKEN_ENV = "LLMHUB_MCP_TOKEN";

function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function claudeTierEnv(ids: readonly string[]): [string, string][] {
  const newest = new Map<string, { id: string; rank: number }>();
  for (const id of ids) {
    const match = CLAUDE_TIER_ID.exec(id);
    if (!match) continue;
    const rank = Number(match[2]) * 100 + Number(match[3] ?? 0);
    if ((newest.get(match[1]!)?.rank ?? -1) < rank) newest.set(match[1]!, { id, rank });
  }
  return CLAUDE_TIERS.flatMap((tier): [string, string][] => {
    const found = newest.get(tier);
    return found ? [[`ANTHROPIC_DEFAULT_${tier.toUpperCase()}_MODEL`, found.id]] : [];
  });
}

export function shouldDisableGatewayMcp(plan: SetupPlan): boolean {
  return Boolean(plan.llm && (plan.llm.disableGatewayMcp || plan.mode === "combined"));
}

export function effectiveApiKey(plan: SetupPlan): string {
  const trimmed = plan.llm?.apiKey?.trim();
  return trimmed || SETUP_KEY_PLACEHOLDER;
}

export function effectiveModel(plan: SetupPlan): string {
  const trimmed = plan.llm?.model?.trim();
  if (trimmed) return trimmed;
  return plan.llm?.models?.[0]?.trim() || SETUP_MODEL_PLACEHOLDER;
}

export function effectiveMcpToken(plan: SetupPlan): string {
  if (!plan.mcp || plan.mcp.auth === "oauth") return "";
  if (plan.mcp.auth === "apiKey") {
    return plan.mcp.token?.trim() || plan.llm?.apiKey?.trim() || SETUP_KEY_PLACEHOLDER;
  }
  return plan.mcp.token?.trim() || SETUP_TOKEN_PLACEHOLDER;
}

export function mcpBearerHeader(plan: SetupPlan): string | null {
  if (!plan.mcp || plan.mcp.auth === "oauth") return null;
  return `Bearer ${effectiveMcpToken(plan)}`;
}

export function tomlKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

function remoteNeedsHttp(urlValue: string): boolean {
  try {
    const parsed = new URL(urlValue);
    return parsed.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

function keyed<T>(entries: readonly SetupMcpEntry[], build: (entry: SetupMcpEntry) => T): Record<string, T> {
  return Object.fromEntries(entries.map((entry) => [entry.name, build(entry)]));
}

export function claudeCodeEnvObject(plan: SetupPlan): Record<string, string> {
  if (!plan.llm) return {};
  const urls = setupGatewayUrls(plan.llm.origin, plan.llm.route);
  const envEntries: [string, string][] = [
    ["ANTHROPIC_BASE_URL", urls.anthropic],
    ["ANTHROPIC_AUTH_TOKEN", effectiveApiKey(plan)],
    ["CLAUDE_CODE_USE_GATEWAY", "1"],
    ["CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY", "1"],
    ...claudeTierEnv(plan.llm.models ?? []),
    ...(shouldDisableGatewayMcp(plan) ? [[`ANTHROPIC_CUSTOM_HEADERS`, `${MCP_OPT_OUT_HEADER}: off`] as [string, string]] : []),
  ];
  return Object.fromEntries(envEntries);
}

export function claudeCodeMcpObject(plan: SetupPlan): Record<string, unknown> {
  if (!plan.mcp) return {};
  const auth = mcpBearerHeader(plan);
  return {
    mcpServers: keyed(plan.mcp.entries, (entry) => ({
      type: "http",
      url: entry.url,
      ...(auth ? { headers: { Authorization: auth } } : {}),
    })),
  };
}

export function codexSections(plan: SetupPlan): { topLevel: Record<string, string>; sections: { header: string; body: string }[] } {
  const topLevel: Record<string, string> = {};
  const sections: { header: string; body: string }[] = [];
  if (plan.llm) {
    const urls = setupGatewayUrls(plan.llm.origin, plan.llm.route);
    topLevel.model_provider = JSON.stringify("llmhub");
    const lines = [
      `name = ${JSON.stringify("LLM Hub")}`,
      `base_url = ${JSON.stringify(urls.openai)}`,
      `model_catalog_url = ${JSON.stringify(urls.models)}`,
      `env_key = ${JSON.stringify(CODEX_API_KEY_ENV)}`,
      `wire_api = ${JSON.stringify("responses")}`,
    ];
    if (shouldDisableGatewayMcp(plan)) {
      lines.push(`http_headers = { ${JSON.stringify(MCP_OPT_OUT_HEADER)} = ${JSON.stringify("off")} }`);
    }
    sections.push({ header: "[model_providers.llmhub]", body: lines.join("\n") });
  }
  if (plan.mcp) {
    const envVar = plan.mcp.auth === "apiKey" ? CODEX_API_KEY_ENV : CODEX_MCP_TOKEN_ENV;
    for (const entry of plan.mcp.entries) {
      const lines = [`url = ${JSON.stringify(entry.url)}`];
      if (plan.mcp.auth !== "oauth") {
        lines.push(`bearer_token_env_var = ${JSON.stringify(envVar)}`);
      }
      sections.push({ header: `[mcp_servers.${tomlKey(entry.name)}]`, body: lines.join("\n") });
    }
  }
  return { topLevel, sections };
}

function renderCodexToml(plan: SetupPlan): string {
  const { topLevel, sections } = codexSections(plan);
  const blocks: string[] = [];
  const topLines = Object.entries(topLevel).map(([key, value]) => `${key} = ${value}`);
  if (topLines.length) blocks.push(topLines.join("\n"));
  for (const section of sections) {
    blocks.push(`${section.header}\n${section.body}`);
  }
  return `${blocks.join("\n\n")}\n`;
}

export function opencodePatch(plan: SetupPlan): Record<string, unknown> {
  const patch: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
  };
  if (plan.llm) {
    const urls = setupGatewayUrls(plan.llm.origin, plan.llm.route);
    const model = effectiveModel(plan);
    const options: Record<string, unknown> = {
      baseURL: urls.openai,
      apiKey: effectiveApiKey(plan),
    };
    if (shouldDisableGatewayMcp(plan)) {
      options.headers = { [MCP_OPT_OUT_HEADER]: "off" };
    }
    patch.provider = {
      llmhub: {
        npm: "@ai-sdk/openai-compatible",
        name: "LLM Hub",
        options,
        models: {
          [model]: { name: model },
        },
      },
    };
    patch.model = `llmhub/${model}`;
  }
  if (plan.mcp) {
    const auth = mcpBearerHeader(plan);
    patch.mcp = keyed(plan.mcp.entries, (entry) => ({
      type: "remote",
      url: entry.url,
      enabled: true,
      ...(auth ? { oauth: false, headers: { Authorization: auth } } : {}),
    }));
  }
  return patch;
}

export function cursorMcpPatch(plan: SetupPlan): Record<string, unknown> {
  if (!plan.mcp) return {};
  const auth = mcpBearerHeader(plan);
  return {
    mcpServers: keyed(plan.mcp.entries, (entry) => (auth ? { url: entry.url, headers: { Authorization: auth } } : { url: entry.url })),
  };
}

function cursorLlmReference(plan: SetupPlan): Record<string, unknown> {
  const urls = setupGatewayUrls(plan.llm!.origin, plan.llm!.route);
  return {
    openaiBaseUrl: urls.openai,
    openaiApiKey: effectiveApiKey(plan),
    model: effectiveModel(plan),
    ...(shouldDisableGatewayMcp(plan) ? { headers: { [MCP_OPT_OUT_HEADER]: "off" } } : {}),
  };
}

export function clineMcpPatch(plan: SetupPlan): Record<string, unknown> {
  if (!plan.mcp) return {};
  const auth = mcpBearerHeader(plan);
  return {
    mcpServers: keyed(plan.mcp.entries, (entry) => ({
      type: "streamableHttp",
      url: entry.url,
      ...(auth ? { headers: { Authorization: auth } } : {}),
    })),
  };
}

function clineLlmReference(plan: SetupPlan): Record<string, unknown> {
  const urls = setupGatewayUrls(plan.llm!.origin, plan.llm!.route);
  return {
    apiProvider: "openai",
    openAiBaseUrl: urls.openai,
    openAiApiKey: effectiveApiKey(plan),
    openAiModelId: effectiveModel(plan),
    ...(shouldDisableGatewayMcp(plan) ? { openAiHeaders: { [MCP_OPT_OUT_HEADER]: "off" } } : {}),
  };
}

export function continueYamlParts(plan: SetupPlan): {
  modelEntry?: { name: string; block: string };
  mcpEntries: { name: string; block: string }[];
  fullContent: string;
} {
  let modelEntry: { name: string; block: string } | undefined;
  if (plan.llm) {
    const urls = setupGatewayUrls(plan.llm.origin, plan.llm.route);
    const model = effectiveModel(plan);
    const lines = [
      `  - name: ${JSON.stringify(model)}`,
      "    provider: openai",
      `    model: ${JSON.stringify(model)}`,
      `    apiBase: ${JSON.stringify(urls.openai)}`,
      `    apiKey: ${JSON.stringify(effectiveApiKey(plan))}`,
    ];
    if (shouldDisableGatewayMcp(plan)) {
      lines.push("    requestOptions:", "      headers:", `        ${MCP_OPT_OUT_HEADER}: ${JSON.stringify("off")}`);
    }
    modelEntry = { name: model, block: lines.join("\n") };
  }
  const auth = mcpBearerHeader(plan);
  const mcpEntries = (plan.mcp?.entries ?? []).map((entry) => {
    const lines = [
      `  - name: ${JSON.stringify(entry.name)}`,
      "    type: streamable-http",
      `    url: ${JSON.stringify(entry.url)}`,
    ];
    if (auth) {
      lines.push("    requestOptions:", "      headers:", `        Authorization: ${JSON.stringify(auth)}`);
    }
    return { name: entry.name, block: lines.join("\n") };
  });
  const docLines = ["name: LLM Hub", "version: 1.0.0", "schema: v1"];
  if (modelEntry) {
    docLines.push("models:", modelEntry.block);
  }
  if (mcpEntries.length) {
    docLines.push("mcpServers:", ...mcpEntries.map((entry) => entry.block));
  }
  return { modelEntry, mcpEntries, fullContent: `${docLines.join("\n")}\n` };
}

export function zedPatch(plan: SetupPlan): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (plan.llm) {
    const urls = setupGatewayUrls(plan.llm.origin, plan.llm.route);
    const model = effectiveModel(plan);
    patch.language_models = {
      openai_compatible: {
        llmhub: {
          api_url: urls.openai,
          available_models: [{ name: model, display_name: model }],
        },
      },
    };
  }
  if (plan.mcp) {
    const auth = mcpBearerHeader(plan);
    patch.context_servers = keyed(plan.mcp.entries, (entry) => (auth ? { url: entry.url, headers: { Authorization: auth } } : { url: entry.url }));
  }
  return patch;
}

export function vscodeMcpPatch(plan: SetupPlan): Record<string, unknown> {
  if (!plan.mcp) return {};
  const auth = mcpBearerHeader(plan);
  return {
    servers: keyed(plan.mcp.entries, (entry) => ({
      type: "http",
      url: entry.url,
      ...(auth ? { headers: { Authorization: auth } } : {}),
    })),
  };
}

export function geminiPatch(plan: SetupPlan): Record<string, unknown> {
  if (!plan.mcp) return {};
  const auth = mcpBearerHeader(plan);
  return {
    mcpServers: keyed(plan.mcp.entries, (entry) => (auth ? { httpUrl: entry.url, headers: { Authorization: auth } } : { httpUrl: entry.url })),
  };
}

export function claudeDesktopGatewayConfig(plan: SetupPlan): Record<string, unknown> {
  const urls = setupGatewayUrls(plan.llm!.origin, plan.llm!.route);
  return {
    inferenceProvider: "gateway",
    inferenceGatewayBaseUrl: urls.anthropic,
    inferenceGatewayApiKey: effectiveApiKey(plan),
    inferenceGatewayAuthScheme: "bearer",
  };
}

export function claudeDesktopMcpPatch(plan: SetupPlan): Record<string, unknown> {
  if (!plan.mcp || plan.mcp.auth === "oauth") return {};
  const auth = mcpBearerHeader(plan) ?? "";
  return {
    mcpServers: keyed(plan.mcp.entries, (entry) => ({
      command: "npx",
      args: [
        "-y",
        "mcp-remote",
        entry.url,
        ...(remoteNeedsHttp(entry.url) ? ["--allow-http"] : []),
        "--header",
        "Authorization:${LLMHUB_AUTH}",
      ],
      env: { LLMHUB_AUTH: auth },
    })),
  };
}

export function buildToolConfigs(plan: SetupPlan): ToolConfigFile[] {
  const files: ToolConfigFile[] = [];
  switch (plan.tool) {
    case "claudeCode": {
      if (plan.llm) {
        files.push({
          id: "claude-settings",
          fileName: "settings.json",
          mimeType: "application/json",
          content: formatJson({ env: claudeCodeEnvObject(plan) }),
          targetPath: "~/.claude/settings.json",
          windowsTargetPath: "%USERPROFILE%\\.claude\\settings.json",
        });
      }
      if (plan.mcp) {
        files.push({
          id: "claude-mcp",
          fileName: "claude-mcp.json",
          mimeType: "application/json",
          content: formatJson(claudeCodeMcpObject(plan)),
          targetPath: "~/.claude.json",
          windowsTargetPath: "%USERPROFILE%\\.claude.json",
        });
      }
      return files;
    }
    case "codex": {
      files.push({
        id: "codex-config",
        fileName: "config.toml",
        mimeType: "application/toml",
        content: renderCodexToml(plan),
        targetPath: "~/.codex/config.toml",
        windowsTargetPath: "%USERPROFILE%\\.codex\\config.toml",
      });
      return files;
    }
    case "opencode": {
      files.push({
        id: "opencode-config",
        fileName: "opencode.json",
        mimeType: "application/json",
        content: formatJson(opencodePatch(plan)),
        targetPath: "~/.config/opencode/opencode.json",
        windowsTargetPath: "%USERPROFILE%\\.config\\opencode\\opencode.json",
      });
      return files;
    }
    case "cursor": {
      if (plan.mcp) {
        files.push({
          id: "cursor-mcp",
          fileName: "mcp.json",
          mimeType: "application/json",
          content: formatJson(cursorMcpPatch(plan)),
          targetPath: "~/.cursor/mcp.json",
          windowsTargetPath: "%USERPROFILE%\\.cursor\\mcp.json",
        });
      }
      if (plan.llm) {
        files.push({
          id: "cursor-llm",
          fileName: "llmhub-cursor.json",
          mimeType: "application/json",
          content: formatJson(cursorLlmReference(plan)),
          targetPath: "~/.cursor/llmhub-settings.json",
          windowsTargetPath: "%USERPROFILE%\\.cursor\\llmhub-settings.json",
        });
      }
      return files;
    }
    case "cline": {
      if (plan.mcp) {
        files.push({
          id: "cline-mcp",
          fileName: "cline_mcp_settings.json",
          mimeType: "application/json",
          content: formatJson(clineMcpPatch(plan)),
          targetPath: "~/.cline/cline_mcp_settings.json",
          windowsTargetPath: "%USERPROFILE%\\.cline\\cline_mcp_settings.json",
        });
      }
      if (plan.llm) {
        files.push({
          id: "cline-llm",
          fileName: "llmhub-cline.json",
          mimeType: "application/json",
          content: formatJson(clineLlmReference(plan)),
          targetPath: "~/.cline/llmhub-provider.json",
          windowsTargetPath: "%USERPROFILE%\\.cline\\llmhub-provider.json",
        });
      }
      return files;
    }
    case "continue": {
      files.push({
        id: "continue-config",
        fileName: "config.yaml",
        mimeType: "application/yaml",
        content: continueYamlParts(plan).fullContent,
        targetPath: "~/.continue/config.yaml",
        windowsTargetPath: "%USERPROFILE%\\.continue\\config.yaml",
      });
      return files;
    }
    case "zed": {
      files.push({
        id: "zed-settings",
        fileName: "settings.json",
        mimeType: "application/json",
        content: formatJson(zedPatch(plan)),
        targetPath: "~/.config/zed/settings.json",
        windowsTargetPath: "%APPDATA%\\Zed\\settings.json",
      });
      return files;
    }
    case "vscode": {
      if (plan.mcp) {
        files.push({
          id: "vscode-mcp",
          fileName: "mcp.json",
          mimeType: "application/json",
          content: formatJson(vscodeMcpPatch(plan)),
          targetPath: "~/.config/Code/User/mcp.json",
          windowsTargetPath: "%APPDATA%\\Code\\User\\mcp.json",
        });
      } else if (plan.llm) {
        const urls = setupGatewayUrls(plan.llm.origin, plan.llm.route);
        files.push({
          id: "vscode-llm",
          fileName: "llmhub-vscode.json",
          mimeType: "application/json",
          content: formatJson({ baseUrl: urls.openai, model: effectiveModel(plan) }),
          targetPath: "~/.vscode/llmhub.json",
          windowsTargetPath: "%USERPROFILE%\\.vscode\\llmhub.json",
        });
      }
      return files;
    }
    case "gemini": {
      if (plan.mcp) {
        files.push({
          id: "gemini-settings",
          fileName: "settings.json",
          mimeType: "application/json",
          content: formatJson(geminiPatch(plan)),
          targetPath: "~/.gemini/settings.json",
          windowsTargetPath: "%USERPROFILE%\\.gemini\\settings.json",
        });
      } else if (plan.llm) {
        const urls = setupGatewayUrls(plan.llm.origin, plan.llm.route);
        files.push({
          id: "gemini-llm",
          fileName: "settings.json",
          mimeType: "application/json",
          content: formatJson({ llmhub: { baseUrl: urls.openai, model: effectiveModel(plan) } }),
          targetPath: "~/.gemini/settings.json",
          windowsTargetPath: "%USERPROFILE%\\.gemini\\settings.json",
        });
      }
      return files;
    }
    case "claudeDesktop": {
      if (plan.llm) {
        files.push({
          id: "claude-desktop-gateway",
          fileName: "llmhub-claude-desktop.json",
          mimeType: "application/json",
          content: formatJson(claudeDesktopGatewayConfig(plan)),
          targetPath: "~/llmhub-claude-desktop.json",
          windowsTargetPath: "%USERPROFILE%\\llmhub-claude-desktop.json",
        });
      }
      if (plan.mcp && plan.mcp.auth !== "oauth") {
        files.push({
          id: "claude-desktop-mcp",
          fileName: "claude_desktop_config.json",
          mimeType: "application/json",
          content: formatJson(claudeDesktopMcpPatch(plan)),
          targetPath: "~/.config/Claude/claude_desktop_config.json",
          windowsTargetPath: "%APPDATA%\\Claude\\claude_desktop_config.json",
        });
      } else if (plan.mcp && plan.mcp.auth === "oauth") {
        files.push({
          id: "claude-desktop-connectors",
          fileName: "llmhub-claude-connectors.json",
          mimeType: "application/json",
          content: formatJson({ connectors: plan.mcp.entries.map((entry) => ({ name: entry.name, url: entry.url })) }),
          targetPath: "~/llmhub-claude-connectors.json",
          windowsTargetPath: "%USERPROFILE%\\llmhub-claude-connectors.json",
        });
      }
      return files;
    }
  }
}

export function buildPrimaryConfig(plan: SetupPlan): ToolConfigFile | null {
  return buildToolConfigs(plan)[0] ?? null;
}
