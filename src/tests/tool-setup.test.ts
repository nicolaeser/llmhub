import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { buildToolConfigs } from "@/lib/tool-setup/configs";
import { SETUP_TOOLS, type SetupPlan } from "@/lib/tool-setup/manifest";
import { renderSetupScript } from "@/lib/tool-setup/scripts";

function basePlan(tool: (typeof SETUP_TOOLS)[number], mode: "llm" | "mcp" | "combined" = "combined"): SetupPlan {
  const needsLlm = mode === "llm" || mode === "combined";
  const needsMcp = mode === "mcp" || mode === "combined";
  return {
    tool,
    mode,
    ...(needsLlm
      ? {
          llm: {
            route: "subscription",
            origin: "https://hub.example",
            apiKey: "sk-hub-test-key",
            model: "claude-sonnet-5-5",
            models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4-5"],
            disableGatewayMcp: mode === "combined",
          },
        }
      : {}),
    ...(needsMcp
      ? {
          mcp: {
            auth: "oauth",
            entries: [
              { name: "github", title: "GitHub", url: "https://hub.example/api/v1/mcp/srv-1" },
              { name: "knowledge", title: "Knowledge bases", url: "https://hub.example/api/v1/mcpkb" },
            ],
          },
        }
      : {}),
  };
}

function makeSandbox() {
  return mkdtempSync(path.join(os.tmpdir(), "llmhub-setup-test-"));
}

function readFileWithMode(filePath: string): { mode: number; content: string } {
  const fd = openSync(filePath, "r");
  try {
    return {
      mode: fstatSync(fd).mode & 0o777,
      content: readFileSync(fd, "utf8"),
    };
  } finally {
    closeSync(fd);
  }
}

function findExecutable(name: string): string | null {
  const res = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
  const found = res.status === 0 ? res.stdout.trim() : "";
  return found || null;
}

test("declarative configs and scripts build cleanly for all supported tools", () => {
  for (const tool of SETUP_TOOLS) {
    const mode = tool === "vscode" || tool === "gemini" ? "mcp" : "combined";
    const plan = basePlan(tool, mode);
    const configs = buildToolConfigs(plan);
    assert.ok(configs.length >= 1, tool);
    for (const cfg of configs) {
      assert.ok(cfg.fileName.length > 0, tool);
      assert.ok(cfg.mimeType.length > 0, tool);
      assert.ok(cfg.content.length > 0, tool);
      assert.ok(cfg.targetPath.length > 0, tool);
    }

    const sh = renderSetupScript(plan, "sh");
    const lines = sh.split("\n");
    assert.equal(lines[0], "#!/usr/bin/env sh", tool);
    for (const line of lines.slice(1)) {
      assert.equal(line.trimStart().startsWith("#"), false, `${tool} sh comment line: ${line}`);
    }
    const syntax = spawnSync("sh", ["-n"], { input: sh, encoding: "utf8" });
    assert.equal(syntax.status, 0, `${tool} sh -n failed: ${syntax.stderr}`);

    const ps1 = renderSetupScript(plan, "ps1");
    assert.match(ps1, /\$PayloadB64 = '[A-Za-z0-9+/=]+'/);
    for (const line of ps1.split("\n")) {
      assert.equal(line.trimStart().startsWith("#"), false, `${tool} ps1 comment line: ${line}`);
    }
  }
});

test("Claude Code and Claude Desktop setups never turn auto mode server checks off", () => {
  const serverCheckOverrides =
    /CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS|CLAUDE_CODE_AUTO_MODE_SERVER|inferenceGatewayAutoModeServerChecks|autoModeEnabled/;
  for (const tool of ["claudeCode", "claudeDesktop"] as const) {
    for (const mode of ["llm", "combined"] as const) {
      const plan = basePlan(tool, mode);
      for (const cfg of buildToolConfigs(plan)) assert.doesNotMatch(cfg.content, serverCheckOverrides, `${tool} ${mode} ${cfg.id}`);
      for (const shell of ["sh", "ps1"] as const)
        assert.doesNotMatch(renderSetupScript(plan, shell), serverCheckOverrides, `${tool} ${mode} ${shell}`);
    }
  }
  const desktop = buildToolConfigs(basePlan("claudeDesktop", "llm")).find((cfg) => cfg.id === "claude-desktop-gateway");
  assert.deepEqual(Object.keys(JSON.parse(desktop!.content) as Record<string, unknown>), [
    "inferenceProvider",
    "inferenceGatewayBaseUrl",
    "inferenceGatewayApiKey",
    "inferenceGatewayAuthScheme",
  ]);
});

test("combined mode automatically injects X-LLMHub-MCP: off for Claude Code, Codex, and OpenCode", () => {
  const claudeCombined = buildToolConfigs(basePlan("claudeCode", "combined"));
  const claudeSettings = JSON.parse(claudeCombined[0]!.content) as { env: Record<string, string> };
  assert.equal(claudeSettings.env.ANTHROPIC_CUSTOM_HEADERS, "X-LLMHub-MCP: off");
  assert.equal(claudeSettings.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-opus-5-5");

  const claudeLlmOnly = buildToolConfigs(basePlan("claudeCode", "llm"));
  const claudeLlmSettings = JSON.parse(claudeLlmOnly[0]!.content) as { env: Record<string, string> };
  assert.equal(claudeLlmSettings.env.ANTHROPIC_CUSTOM_HEADERS, undefined);

  const codexCombined = buildToolConfigs(basePlan("codex", "combined"));
  assert.match(codexCombined[0]!.content, /http_headers = \{ "X-LLMHub-MCP" = "off" \}/);
  assert.match(codexCombined[0]!.content, /\[mcp_servers\.github\]/);

  const codexLlmOnly = buildToolConfigs(basePlan("codex", "llm"));
  assert.doesNotMatch(codexLlmOnly[0]!.content, /X-LLMHub-MCP/);

  const opencodeCombined = buildToolConfigs(basePlan("opencode", "combined"));
  const opencodeJson = JSON.parse(opencodeCombined[0]!.content) as {
    provider: { llmhub: { options: { headers?: Record<string, string> } } };
    mcp: Record<string, unknown>;
  };
  assert.deepEqual(opencodeJson.provider.llmhub.options.headers, { "X-LLMHub-MCP": "off" });
  assert.ok(opencodeJson.mcp.github);
  assert.ok(opencodeJson.mcp.knowledge);

  const opencodeLlmOnly = buildToolConfigs(basePlan("opencode", "llm"));
  const opencodeLlmJson = JSON.parse(opencodeLlmOnly[0]!.content) as {
    provider: { llmhub: { options: { headers?: Record<string, string> } } };
  };
  assert.equal(opencodeLlmJson.provider.llmhub.options.headers, undefined);
});

test("POSIX sh script safely encodes shell metacharacters without shell injection", () => {
  const home = makeSandbox();
  const marker = path.join(home, "pwned-marker");
  try {
    const evilKey = `sk-hub-'; touch "${marker}"; $(touch "${marker}") \`touch ${marker}\` $HOME \\ "end"`;
    const evilModel = `model-'$(touch ${marker})-"quoted"`;
    const plan: SetupPlan = {
      tool: "opencode",
      mode: "llm",
      llm: {
        route: "api",
        origin: "https://hub.example",
        apiKey: evilKey,
        model: evilModel,
        disableGatewayMcp: false,
      },
    };
    const sh = renderSetupScript(plan, "sh");
    assert.equal(sh.includes(evilKey), false);
    assert.equal(sh.includes(evilModel), false);
    assert.match(sh, /^PAYLOAD_B64='[A-Za-z0-9+/=]+'$/m);

    const run = spawnSync("sh", [], {
      input: sh,
      encoding: "utf8",
      env: { ...process.env, HOME: home, http_proxy: "", https_proxy: "" },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(marker), false);

    const written = JSON.parse(readFileSync(path.join(home, ".config/opencode/opencode.json"), "utf8")) as {
      provider: { llmhub: { options: { apiKey: string } } };
      model: string;
    };
    assert.equal(written.provider.llmhub.options.apiKey, evilKey);
    assert.equal(written.model, `llmhub/${evilModel}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("POSIX sh script backs up existing files and non-destructively merges Claude Code and OpenCode configs", () => {
  const home = makeSandbox();
  try {
    const claudeDir = path.join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const claudeFile = path.join(claudeDir, "settings.json");
    const originalClaude = {
      theme: "dark",
      permissions: { allow: ["Read"] },
      env: { EXISTING_VAR: "keep-me", ANTHROPIC_BASE_URL: "https://old.example" },
    };
    writeFileSync(claudeFile, JSON.stringify(originalClaude, null, 2));

    const claudePlan: SetupPlan = {
      tool: "claudeCode",
      mode: "combined",
      llm: {
        route: "subscription",
        origin: "https://hub.example",
        model: "claude-opus-5-5",
        models: ["claude-opus-5-5", "claude-sonnet-5-5"],
        disableGatewayMcp: true,
      },
      mcp: {
        auth: "oauth",
        entries: [{ name: "github", title: "GitHub", url: "https://hub.example/api/v1/mcp/srv-1" }],
      },
    };
    const shClaude = renderSetupScript(claudePlan, "sh");
    const runClaude = spawnSync("sh", [], {
      input: shClaude,
      encoding: "utf8",
      env: { ...process.env, HOME: home },
    });
    assert.equal(runClaude.status, 0, runClaude.stderr);
    assert.match(runClaude.stdout, /Backed up .*settings\.json -> .*settings\.json\.llmhub-backup-\d{8}-\d{6}/);
    assert.match(runClaude.stdout, /Restore with: cp ".*settings\.json\.llmhub-backup-\d{8}-\d{6}" ".*settings\.json"/);

    const claudeBackups = readdirSync(claudeDir).filter((name) => name.startsWith("settings.json.llmhub-backup-"));
    assert.equal(claudeBackups.length, 1);
    const claudeBackup = readFileWithMode(path.join(claudeDir, claudeBackups[0]!));
    assert.deepEqual(JSON.parse(claudeBackup.content), originalClaude);
    assert.equal(claudeBackup.mode, 0o600);

    const claudeMergedFile = readFileWithMode(claudeFile);
    assert.equal(claudeMergedFile.mode, 0o600);
    const mergedClaude = JSON.parse(claudeMergedFile.content) as {
      theme: string;
      permissions: { allow: string[] };
      env: Record<string, string>;
    };
    assert.equal(mergedClaude.theme, "dark");
    assert.deepEqual(mergedClaude.permissions, { allow: ["Read"] });
    assert.equal(mergedClaude.env.EXISTING_VAR, "keep-me");
    assert.equal(mergedClaude.env.ANTHROPIC_BASE_URL, "https://hub.example/api/subscription");
    assert.equal(mergedClaude.env.ANTHROPIC_CUSTOM_HEADERS, "X-LLMHub-MCP: off");
    assert.equal(mergedClaude.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-opus-5-5");

    const opencodeDir = path.join(home, ".config/opencode");
    mkdirSync(opencodeDir, { recursive: true });
    const opencodeFile = path.join(opencodeDir, "opencode.json");
    const originalOpencode = {
      theme: "system",
      provider: {
        otherProvider: { name: "Other", options: { baseURL: "https://other.example/v1" } },
      },
      mcp: {
        localTool: { type: "local", command: ["echo", "hi"] },
      },
    };
    writeFileSync(opencodeFile, JSON.stringify(originalOpencode, null, 2));

    const opencodePlan: SetupPlan = {
      tool: "opencode",
      mode: "combined",
      llm: {
        route: "api",
        origin: "https://hub.example",
        model: "gpt-5",
        disableGatewayMcp: true,
      },
      mcp: {
        auth: "token",
        token: "sk-mcp-secret",
        entries: [{ name: "docs", title: "Docs", url: "https://hub.example/api/v1/mcp/srv-2" }],
      },
    };
    const shOpencode = renderSetupScript(opencodePlan, "sh");
    const runOpencode = spawnSync("sh", [], {
      input: shOpencode,
      encoding: "utf8",
      env: { ...process.env, HOME: home },
    });
    assert.equal(runOpencode.status, 0, runOpencode.stderr);

    const opencodeBackups = readdirSync(opencodeDir).filter((name) => name.startsWith("opencode.json.llmhub-backup-"));
    assert.equal(opencodeBackups.length, 1);
    assert.deepEqual(JSON.parse(readFileSync(path.join(opencodeDir, opencodeBackups[0]!), "utf8")), originalOpencode);

    const mergedOpencode = JSON.parse(readFileSync(opencodeFile, "utf8")) as {
      theme: string;
      model: string;
      provider: Record<string, { options?: { headers?: Record<string, string>; baseURL?: string } }>;
      mcp: Record<string, { url?: string; headers?: { Authorization?: string } }>;
    };
    assert.equal(mergedOpencode.theme, "system");
    assert.equal(mergedOpencode.model, "llmhub/gpt-5");
    assert.equal(mergedOpencode.provider.otherProvider?.options?.baseURL, "https://other.example/v1");
    assert.deepEqual(mergedOpencode.provider.llmhub?.options?.headers, { "X-LLMHub-MCP": "off" });
    assert.ok(mergedOpencode.mcp.localTool);
    assert.equal(mergedOpencode.mcp.docs?.url, "https://hub.example/api/v1/mcp/srv-2");
    assert.equal(mergedOpencode.mcp.docs?.headers?.Authorization, "Bearer sk-mcp-secret");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("POSIX sh script performs section-scoped upsert for Codex TOML and Continue YAML without clobbering", () => {
  const home = makeSandbox();
  try {
    const codexDir = path.join(home, ".codex");
    mkdirSync(codexDir, { recursive: true });
    const codexFile = path.join(codexDir, "config.toml");
    writeFileSync(
      codexFile,
      [
        'model = "o3"',
        'model_provider = "openai"',
        "",
        "[model_providers.custom]",
        'name = "Custom"',
        'base_url = "https://custom.example/v1"',
        "",
        "[mcp_servers.existing]",
        'url = "https://existing.example/mcp"',
        "",
      ].join("\n"),
    );

    const codexPlan: SetupPlan = {
      tool: "codex",
      mode: "combined",
      llm: {
        route: "api",
        origin: "https://hub.example",
        disableGatewayMcp: true,
      },
      mcp: {
        auth: "oauth",
        entries: [{ name: "github", title: "GitHub", url: "https://hub.example/api/v1/mcp/srv-1" }],
      },
    };
    const runCodex = spawnSync("sh", [], {
      input: renderSetupScript(codexPlan, "sh"),
      encoding: "utf8",
      env: { ...process.env, HOME: home },
    });
    assert.equal(runCodex.status, 0, runCodex.stderr);
    const updatedCodex = readFileSync(codexFile, "utf8");
    assert.match(updatedCodex, /model = "o3"/);
    assert.match(updatedCodex, /model_provider = "llmhub"/);
    assert.match(updatedCodex, /\[model_providers\.custom\]/);
    assert.match(updatedCodex, /\[model_providers\.llmhub\]/);
    assert.match(updatedCodex, /http_headers = \{ "X-LLMHub-MCP" = "off" \}/);
    assert.match(updatedCodex, /\[mcp_servers\.existing\]/);
    assert.match(updatedCodex, /\[mcp_servers\.github\]/);

    const continueDir = path.join(home, ".continue");
    mkdirSync(continueDir, { recursive: true });
    const continueFile = path.join(continueDir, "config.yaml");
    writeFileSync(
      continueFile,
      [
        "name: Personal",
        "version: 1.0.0",
        "schema: v1",
        "models:",
        '  - name: "existing-model"',
        "    provider: anthropic",
        '    model: "claude-old"',
        "context:",
        "  - provider: code",
        "",
      ].join("\n"),
    );

    const continuePlan: SetupPlan = {
      tool: "continue",
      mode: "combined",
      llm: {
        route: "api",
        origin: "https://hub.example",
        model: "gpt-5",
        disableGatewayMcp: true,
      },
      mcp: {
        auth: "oauth",
        entries: [{ name: "kb", title: "KB", url: "https://hub.example/api/v1/mcpkb" }],
      },
    };
    const runContinue = spawnSync("sh", [], {
      input: renderSetupScript(continuePlan, "sh"),
      encoding: "utf8",
      env: { ...process.env, HOME: home },
    });
    assert.equal(runContinue.status, 0, runContinue.stderr);
    const updatedContinue = readFileSync(continueFile, "utf8");
    assert.match(updatedContinue, /existing-model/);
    assert.match(updatedContinue, /name: "gpt-5"/);
    assert.match(updatedContinue, /X-LLMHub-MCP: "off"/);
    assert.match(updatedContinue, /context:/);
    assert.match(updatedContinue, /mcpServers:/);
    assert.match(updatedContinue, /name: "kb"/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("POSIX sh script refuses to overwrite invalid JSON and falls back cleanly to python3 or fails clearly without runtimes", () => {
  const home = makeSandbox();
  const binNoNode = path.join(home, "bin-py");
  const binEmpty = path.join(home, "bin-empty");
  try {
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    const brokenFile = path.join(home, ".claude/settings.json");
    writeFileSync(brokenFile, "{ not valid json");

    const claudePlan: SetupPlan = {
      tool: "claudeCode",
      mode: "llm",
      llm: { route: "api", origin: "https://hub.example", disableGatewayMcp: false },
    };
    const sh = renderSetupScript(claudePlan, "sh");
    const failedJson = spawnSync("sh", [], {
      input: sh,
      encoding: "utf8",
      env: { ...process.env, HOME: home },
    });
    assert.notEqual(failedJson.status, 0);
    assert.match(failedJson.stderr, /not valid JSON/i);
    assert.equal(readFileSync(brokenFile, "utf8"), "{ not valid json");

    mkdirSync(binEmpty, { recursive: true });
    const noRuntime = spawnSync("/bin/sh", [], {
      input: sh,
      encoding: "utf8",
      env: { HOME: home, PATH: binEmpty, NODE_ENV: "development" },
    });
    assert.notEqual(noRuntime.status, 0);
    assert.match(noRuntime.stderr, /node or python3 is required/i);

    const python3Path = findExecutable("python3");
    if (python3Path) {
      mkdirSync(binNoNode, { recursive: true });
      symlinkSync(python3Path, path.join(binNoNode, "python3"));
      writeFileSync(brokenFile, JSON.stringify({ keep: 42 }, null, 2));
      const pyRun = spawnSync("/bin/sh", [], {
        input: sh,
        encoding: "utf8",
        env: { HOME: home, PATH: binNoNode, NODE_ENV: "development" },
      });
      assert.equal(pyRun.status, 0, pyRun.stderr);
      const merged = JSON.parse(readFileSync(brokenFile, "utf8")) as { keep: number; env: Record<string, string> };
      assert.equal(merged.keep, 42);
      assert.equal(merged.env.ANTHROPIC_BASE_URL, "https://hub.example/api");
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
