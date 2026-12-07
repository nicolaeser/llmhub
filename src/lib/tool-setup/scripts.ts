import {
  claudeCodeEnvObject,
  claudeCodeMcpObject,
  claudeDesktopGatewayConfig,
  claudeDesktopMcpPatch,
  clineMcpPatch,
  codexSections,
  continueYamlParts,
  cursorMcpPatch,
  effectiveApiKey,
  effectiveModel,
  geminiPatch,
  mcpBearerHeader,
  opencodePatch,
  shouldDisableGatewayMcp,
  vscodeMcpPatch,
  zedPatch,
} from "./configs";
import {
  MCP_OPT_OUT_HEADER,
  SETUP_KEY_PLACEHOLDER,
  setupGatewayUrls,
  setupPlanSchema,
  type SetupMode,
  type SetupPlan,
  type SetupShell,
  type SetupTool,
} from "./manifest";

type JsonMergeOp = {
  kind: "json-merge";
  relPath: string;
  winPath: string;
  macPath?: string;
  patch: Record<string, unknown>;
};

type TomlUpsertOp = {
  kind: "toml-upsert";
  relPath: string;
  winPath: string;
  topLevel: Record<string, string>;
  sections: { header: string; body: string }[];
};

type YamlUpsertOp = {
  kind: "yaml-upsert";
  relPath: string;
  winPath: string;
  modelEntry?: { name: string; block: string };
  mcpEntries: { name: string; block: string }[];
  fallbackContent: string;
};

type FileWriteOp = {
  kind: "file-write";
  relPath: string;
  winPath: string;
  macPath?: string;
  content: string;
};

type ClaudeMcpOp = {
  kind: "claude-mcp";
  entries: { name: string; url: string; authHeader?: string }[];
  fallbackPath: string;
  winFallbackPath: string;
  fallbackPatch: Record<string, unknown>;
};

type SetupOp = JsonMergeOp | TomlUpsertOp | YamlUpsertOp | FileWriteOp | ClaudeMcpOp;

type SetupBundle = {
  tool: SetupTool;
  mode: SetupMode;
  ops: SetupOp[];
  check?: { url: string; apiKey: string };
  nextSteps: string[];
};

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeBase64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const hasB = i + 1 < bytes.length;
    const hasC = i + 2 < bytes.length;
    const b = hasB ? bytes[i + 1]! : 0;
    const c = hasC ? bytes[i + 2]! : 0;
    out += BASE64_CHARS[a >> 2];
    out += BASE64_CHARS[((a & 3) << 4) | (b >> 4)];
    out += hasB ? BASE64_CHARS[((b & 15) << 2) | (c >> 6)] : "=";
    out += hasC ? BASE64_CHARS[c & 63] : "=";
  }
  return out;
}

function buildBundle(rawPlan: SetupPlan): SetupBundle {
  const plan = setupPlanSchema.parse(rawPlan);
  const ops: SetupOp[] = [];
  const nextSteps: string[] = [];
  const bearer = mcpBearerHeader(plan);

  switch (plan.tool) {
    case "claudeCode": {
      if (plan.llm) {
        ops.push({
          kind: "json-merge",
          relPath: ".claude/settings.json",
          winPath: "%USERPROFILE%\\.claude\\settings.json",
          patch: { env: claudeCodeEnvObject(plan) },
        });
      }
      if (plan.mcp) {
        ops.push({
          kind: "claude-mcp",
          entries: plan.mcp.entries.map((entry) => ({
            name: entry.name,
            url: entry.url,
            ...(bearer ? { authHeader: `Authorization: ${bearer}` } : {}),
          })),
          fallbackPath: ".claude.json",
          winFallbackPath: "%USERPROFILE%\\.claude.json",
          fallbackPatch: claudeCodeMcpObject(plan),
        });
        if (plan.mcp.auth === "oauth") {
          nextSteps.push("Start claude and run /mcp to sign in to each configured MCP server.");
        }
      }
      if (plan.llm) {
        nextSteps.push("Start claude in a new terminal and verify /status shows the LLM Hub address.");
      }
      break;
    }
    case "codex": {
      const { topLevel, sections } = codexSections(plan);
      ops.push({
        kind: "toml-upsert",
        relPath: ".codex/config.toml",
        winPath: "%USERPROFILE%\\.codex\\config.toml",
        topLevel,
        sections,
      });
      if (plan.llm) {
        nextSteps.push("Export LLMHUB_API_KEY in your shell profile before starting codex.");
      }
      if (plan.mcp?.auth === "token") {
        nextSteps.push("Export LLMHUB_MCP_TOKEN in your shell profile for MCP authentication.");
      }
      if (plan.mcp?.auth === "oauth") {
        for (const entry of plan.mcp.entries) {
          nextSteps.push(`Run: codex mcp login ${entry.name}`);
        }
      }
      break;
    }
    case "opencode": {
      ops.push({
        kind: "json-merge",
        relPath: ".config/opencode/opencode.json",
        winPath: "%USERPROFILE%\\.config\\opencode\\opencode.json",
        patch: opencodePatch(plan),
      });
      if (plan.mcp?.auth === "oauth") {
        for (const entry of plan.mcp.entries) {
          nextSteps.push(`Run: opencode mcp auth ${entry.name}`);
        }
      }
      if (plan.llm) {
        nextSteps.push("Start opencode and run opencode models llmhub to verify.");
      }
      break;
    }
    case "cursor": {
      if (plan.mcp) {
        ops.push({
          kind: "json-merge",
          relPath: ".cursor/mcp.json",
          winPath: "%USERPROFILE%\\.cursor\\mcp.json",
          patch: cursorMcpPatch(plan),
        });
        if (plan.mcp.auth === "oauth") {
          nextSteps.push("Open Cursor Settings -> MCP and click Sign in for each server.");
        }
      }
      if (plan.llm) {
        const urls = setupGatewayUrls(plan.llm.origin, plan.llm.route);
        ops.push({
          kind: "file-write",
          relPath: ".cursor/llmhub-settings.json",
          winPath: "%USERPROFILE%\\.cursor\\llmhub-settings.json",
          content: `${JSON.stringify(
            {
              openaiBaseUrl: urls.openai,
              openaiApiKey: effectiveApiKey(plan),
              model: effectiveModel(plan),
              ...(shouldDisableGatewayMcp(plan) ? { headers: { [MCP_OPT_OUT_HEADER]: "off" } } : {}),
            },
            null,
            2,
          )}\n`,
        });
        nextSteps.push("Open Cursor Settings -> Models and apply the Base URL, API key, and model saved in ~/.cursor/llmhub-settings.json.");
      }
      break;
    }
    case "cline": {
      if (plan.mcp) {
        ops.push({
          kind: "json-merge",
          relPath: ".cline/cline_mcp_settings.json",
          winPath: "%USERPROFILE%\\.cline\\cline_mcp_settings.json",
          patch: clineMcpPatch(plan),
        });
      }
      if (plan.llm) {
        const urls = setupGatewayUrls(plan.llm.origin, plan.llm.route);
        ops.push({
          kind: "file-write",
          relPath: ".cline/llmhub-provider.json",
          winPath: "%USERPROFILE%\\.cline\\llmhub-provider.json",
          content: `${JSON.stringify(
            {
              apiProvider: "openai",
              openAiBaseUrl: urls.openai,
              openAiApiKey: effectiveApiKey(plan),
              openAiModelId: effectiveModel(plan),
              ...(shouldDisableGatewayMcp(plan) ? { openAiHeaders: { [MCP_OPT_OUT_HEADER]: "off" } } : {}),
            },
            null,
            2,
          )}\n`,
        });
        nextSteps.push("Open Cline settings, pick OpenAI Compatible, and copy the values from ~/.cline/llmhub-provider.json.");
      }
      break;
    }
    case "continue": {
      const yaml = continueYamlParts(plan);
      ops.push({
        kind: "yaml-upsert",
        relPath: ".continue/config.yaml",
        winPath: "%USERPROFILE%\\.continue\\config.yaml",
        modelEntry: yaml.modelEntry,
        mcpEntries: yaml.mcpEntries,
        fallbackContent: yaml.fullContent,
      });
      nextSteps.push("Open Continue; it reloads ~/.continue/config.yaml automatically.");
      break;
    }
    case "zed": {
      ops.push({
        kind: "json-merge",
        relPath: ".config/zed/settings.json",
        winPath: "%APPDATA%\\Zed\\settings.json",
        patch: zedPatch(plan),
      });
      if (plan.llm) {
        nextSteps.push("Open Zed Settings -> AI -> LLM Providers and add your LLM Hub API key to the llmhub provider.");
      }
      break;
    }
    case "vscode": {
      if (plan.mcp) {
        ops.push({
          kind: "json-merge",
          relPath: ".config/Code/User/mcp.json",
          macPath: "Library/Application Support/Code/User/mcp.json",
          winPath: "%APPDATA%\\Code\\User\\mcp.json",
          patch: vscodeMcpPatch(plan),
        });
        if (plan.mcp.auth === "oauth") {
          nextSteps.push("Open VS Code and sign in when prompted by the MCP server.");
        }
      }
      break;
    }
    case "gemini": {
      if (plan.mcp) {
        ops.push({
          kind: "json-merge",
          relPath: ".gemini/settings.json",
          winPath: "%USERPROFILE%\\.gemini\\settings.json",
          patch: geminiPatch(plan),
        });
        if (plan.mcp.auth === "oauth") {
          for (const entry of plan.mcp.entries) {
            nextSteps.push(`In Gemini CLI, run: /mcp auth ${entry.name}`);
          }
        }
      }
      break;
    }
    case "claudeDesktop": {
      if (plan.llm) {
        ops.push({
          kind: "file-write",
          relPath: "llmhub-claude-desktop.json",
          winPath: "%USERPROFILE%\\llmhub-claude-desktop.json",
          content: `${JSON.stringify(claudeDesktopGatewayConfig(plan), null, 2)}\n`,
        });
        nextSteps.push("In Claude Desktop, open Developer -> Configure Third-Party Inference and import ~/llmhub-claude-desktop.json.");
      }
      if (plan.mcp && plan.mcp.auth !== "oauth") {
        ops.push({
          kind: "json-merge",
          relPath: ".config/Claude/claude_desktop_config.json",
          macPath: "Library/Application Support/Claude/claude_desktop_config.json",
          winPath: "%APPDATA%\\Claude\\claude_desktop_config.json",
          patch: claudeDesktopMcpPatch(plan),
        });
        nextSteps.push("Restart Claude Desktop to load the MCP servers.");
      } else if (plan.mcp && plan.mcp.auth === "oauth") {
        ops.push({
          kind: "file-write",
          relPath: "llmhub-claude-connectors.json",
          winPath: "%USERPROFILE%\\llmhub-claude-connectors.json",
          content: `${JSON.stringify({ connectors: plan.mcp.entries.map((entry) => ({ name: entry.name, url: entry.url })) }, null, 2)}\n`,
        });
        nextSteps.push("In Claude Desktop, add each Custom Connector listed in ~/llmhub-claude-connectors.json.");
      }
      break;
    }
  }

  let check: { url: string; apiKey: string } | undefined;
  const trimmedKey = plan.llm?.apiKey?.trim() ?? "";
  if (plan.llm && trimmedKey && trimmedKey !== SETUP_KEY_PLACEHOLDER) {
    const urls = setupGatewayUrls(plan.llm.origin, plan.llm.route);
    check = { url: urls.models, apiKey: trimmedKey };
  }

  return { tool: plan.tool, mode: plan.mode, ops, ...(check ? { check } : {}), nextSteps };
}

const NODE_RUNNER = [
  "const fs = require(\"fs\");",
  "const os = require(\"os\");",
  "const path = require(\"path\");",
  "const cp = require(\"child_process\");",
  "const bundle = JSON.parse(Buffer.from(process.env.PAYLOAD_B64 || \"\", \"base64\").toString(\"utf8\"));",
  "const home = process.env.HOME || os.homedir();",
  "const isMac = process.platform === \"darwin\";",
  "function stamp() {",
  "  const d = new Date();",
  "  const p = (n) => String(n).padStart(2, \"0\");",
  "  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;",
  "}",
  "function resolveTarget(relPath, macPath) {",
  "  return path.join(home, isMac && macPath ? macPath : relPath);",
  "}",
  "function backupFile(target) {",
  "  if (!fs.existsSync(target)) return null;",
  "  const base = `${target}.llmhub-backup-${stamp()}`;",
  "  let backup = base;",
  "  let idx = 1;",
  "  while (fs.existsSync(backup)) { backup = `${base}-${idx}`; idx += 1; }",
  "  fs.copyFileSync(target, backup);",
  "  fs.chmodSync(backup, 0o600);",
  "  console.log(`Backed up ${target} -> ${backup}`);",
  "  console.log(`Restore with: cp \"${backup}\" \"${target}\"`);",
  "  return backup;",
  "}",
  "function atomicWrite(target, content) {",
  "  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });",
  "  const tmp = `${target}.llmhub-tmp-${process.pid}-${Date.now()}`;",
  "  try {",
  "    fs.writeFileSync(tmp, content, { encoding: \"utf8\", mode: 0o600 });",
  "    fs.chmodSync(tmp, 0o600);",
  "    fs.renameSync(tmp, target);",
  "  } catch (err) {",
  "    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}",
  "    throw err;",
  "  }",
  "}",
  "function isPlain(v) { return Boolean(v && typeof v === \"object\" && !Array.isArray(v)); }",
  "function deepMerge(base, patch) {",
  "  const out = isPlain(base) ? { ...base } : {};",
  "  for (const key of Object.keys(patch)) {",
  "    if (key === \"__proto__\" || key === \"constructor\" || key === \"prototype\") continue;",
  "    const next = patch[key];",
  "    out[key] = isPlain(out[key]) && isPlain(next) ? deepMerge(out[key], next) : next;",
  "  }",
  "  return out;",
  "}",
  "function applyJsonMerge(target, patch) {",
  "  let existing = {};",
  "  if (fs.existsSync(target)) {",
  "    const raw = fs.readFileSync(target, \"utf8\");",
  "    if (raw.trim()) {",
  "      let parsed;",
  "      try { parsed = JSON.parse(raw); } catch {",
  "        throw new Error(`Existing file ${target} is not valid JSON. Refusing to overwrite.`);",
  "      }",
  "      if (!isPlain(parsed)) throw new Error(`Existing file ${target} must contain a JSON object.`);",
  "      existing = parsed;",
  "    }",
  "    backupFile(target);",
  "  }",
  "  const merged = deepMerge(existing, patch);",
  "  atomicWrite(target, `${JSON.stringify(merged, null, 2)}\\n`);",
  "  console.log(`Updated ${target}`);",
  "}",
  "function escRe(value) { return value.replace(/[.*+?^${}()|[\\]\\\\]/g, \"\\\\$&\"); }",
  "function trimBlankTail(lines) {",
  "  const out = [...lines];",
  "  while (out.length && out[out.length - 1].trim() === \"\") out.pop();",
  "  return out;",
  "}",
  "function applyTomlUpsert(target, op) {",
  "  let raw = \"\";",
  "  if (fs.existsSync(target)) {",
  "    raw = fs.readFileSync(target, \"utf8\");",
  "    backupFile(target);",
  "  }",
  "  const preamble = [];",
  "  const sections = [];",
  "  let current = null;",
  "  for (const line of raw ? raw.replace(/\\r\\n/g, \"\\n\").split(\"\\n\") : []) {",
  "    if (/^\\s*\\[[^\\]]+\\]\\s*$/.test(line)) {",
  "      current = { header: line.trim(), lines: [] };",
  "      sections.push(current);",
  "    } else if (current) {",
  "      current.lines.push(line);",
  "    } else {",
  "      preamble.push(line);",
  "    }",
  "  }",
  "  for (const [key, value] of Object.entries(op.topLevel || {})) {",
  "    const re = new RegExp(`^\\\\s*${escRe(key)}\\\\s*=`);",
  "    const idx = preamble.findIndex((line) => re.test(line));",
  "    const nextLine = `${key} = ${value}`;",
  "    if (idx >= 0) preamble[idx] = nextLine;",
  "    else preamble.unshift(nextLine);",
  "  }",
  "  for (const sec of op.sections || []) {",
  "    const idx = sections.findIndex((item) => item.header === sec.header);",
  "    const nextLines = sec.body.split(\"\\n\");",
  "    if (idx >= 0) sections[idx].lines = nextLines;",
  "    else sections.push({ header: sec.header, lines: nextLines });",
  "  }",
  "  const blocks = [];",
  "  const cleanPre = trimBlankTail(preamble);",
  "  if (cleanPre.length) blocks.push(cleanPre.join(\"\\n\"));",
  "  for (const sec of sections) {",
  "    const cleanBody = trimBlankTail(sec.lines);",
  "    blocks.push(cleanBody.length ? `${sec.header}\\n${cleanBody.join(\"\\n\")}` : sec.header);",
  "  }",
  "  atomicWrite(target, `${blocks.join(\"\\n\\n\")}\\n`);",
  "  console.log(`Updated ${target}`);",
  "}",
  "function parseYamlItemName(lines) {",
  "  for (const line of lines) {",
  "    const match = /^\\s*(?:-\\s+)?name:\\s*(.+?)\\s*$/.exec(line);",
  "    if (!match) continue;",
  "    const raw = match[1];",
  "    if (raw.startsWith(\"\\\"\") && raw.endsWith(\"\\\"\")) {",
  "      try { return JSON.parse(raw); } catch { return raw.slice(1, -1); }",
  "    }",
  "    return raw;",
  "  }",
  "  return null;",
  "}",
  "function upsertYamlList(content, sectionKey, entries) {",
  "  if (!entries.length) return content;",
  "  const lines = content.replace(/\\r\\n/g, \"\\n\").split(\"\\n\");",
  "  while (lines.length && lines[lines.length - 1] === \"\") lines.pop();",
  "  const headerRe = new RegExp(`^${escRe(sectionKey)}:\\\\s*$`);",
  "  const start = lines.findIndex((line) => headerRe.test(line));",
  "  if (start < 0) {",
  "    lines.push(`${sectionKey}:`);",
  "    for (const entry of entries) lines.push(...entry.block.split(\"\\n\"));",
  "    return `${lines.join(\"\\n\")}\\n`;",
  "  }",
  "  let end = start + 1;",
  "  while (end < lines.length && (lines[end].trim() === \"\" || /^\\s+/.test(lines[end]) || /^\\s*-/.test(lines[end]))) end += 1;",
  "  const body = lines.slice(start + 1, end);",
  "  const items = [];",
  "  let cur = null;",
  "  const prefix = [];",
  "  for (const line of body) {",
  "    if (/^\\s*-\\s+/.test(line)) {",
  "      cur = [line];",
  "      items.push(cur);",
  "    } else if (cur) {",
  "      cur.push(line);",
  "    } else if (line.trim() !== \"\") {",
  "      prefix.push(line);",
  "    }",
  "  }",
  "  for (const entry of entries) {",
  "    const nextLines = entry.block.split(\"\\n\");",
  "    const idx = items.findIndex((item) => parseYamlItemName(item) === entry.name);",
  "    if (idx >= 0) items[idx] = nextLines;",
  "    else items.push(nextLines);",
  "  }",
  "  const rebuilt = [...prefix, ...items.flatMap((item) => trimBlankTail(item))];",
  "  const merged = [...lines.slice(0, start + 1), ...rebuilt, ...lines.slice(end)];",
  "  return `${merged.join(\"\\n\")}\\n`;",
  "}",
  "function applyYamlUpsert(target, op) {",
  "  if (!fs.existsSync(target)) {",
  "    atomicWrite(target, op.fallbackContent);",
  "    console.log(`Created ${target}`);",
  "    return;",
  "  }",
  "  let content = fs.readFileSync(target, \"utf8\");",
  "  backupFile(target);",
  "  if (op.modelEntry) content = upsertYamlList(content, \"models\", [op.modelEntry]);",
  "  if (op.mcpEntries && op.mcpEntries.length) content = upsertYamlList(content, \"mcpServers\", op.mcpEntries);",
  "  atomicWrite(target, content);",
  "  console.log(`Updated ${target}`);",
  "}",
  "function hasClaudeCli() {",
  "  const probe = cp.spawnSync(\"claude\", [\"--version\"], { stdio: \"ignore\" });",
  "  return !probe.error && probe.status === 0;",
  "}",
  "function applyClaudeMcp(op) {",
  "  if (hasClaudeCli()) {",
  "    let allOk = true;",
  "    for (const entry of op.entries) {",
  "      const args = [\"mcp\", \"add\", \"--transport\", \"http\", \"--scope\", \"user\", entry.name, entry.url];",
  "      if (entry.authHeader) args.push(\"--header\", entry.authHeader);",
  "      let res = cp.spawnSync(\"claude\", args, { stdio: \"inherit\" });",
  "      if (res.status !== 0) {",
  "        cp.spawnSync(\"claude\", [\"mcp\", \"remove\", entry.name, \"--scope\", \"user\"], { stdio: \"ignore\" });",
  "        res = cp.spawnSync(\"claude\", args, { stdio: \"inherit\" });",
  "      }",
  "      if (res.status !== 0) allOk = false;",
  "    }",
  "    if (allOk) return;",
  "  }",
  "  const target = resolveTarget(op.fallbackPath);",
  "  applyJsonMerge(target, op.fallbackPatch);",
  "}",
  "(async () => {",
  "  for (const op of bundle.ops || []) {",
  "    if (op.kind === \"json-merge\") {",
  "      applyJsonMerge(resolveTarget(op.relPath, op.macPath), op.patch);",
  "    } else if (op.kind === \"toml-upsert\") {",
  "      applyTomlUpsert(resolveTarget(op.relPath), op);",
  "    } else if (op.kind === \"yaml-upsert\") {",
  "      applyYamlUpsert(resolveTarget(op.relPath), op);",
  "    } else if (op.kind === \"file-write\") {",
  "      const target = resolveTarget(op.relPath, op.macPath);",
  "      backupFile(target);",
  "      atomicWrite(target, op.content);",
  "      console.log(`Updated ${target}`);",
  "    } else if (op.kind === \"claude-mcp\") {",
  "      applyClaudeMcp(op);",
  "    }",
  "  }",
  "  if (bundle.check && typeof fetch === \"function\") {",
  "    const controller = new AbortController();",
  "    const timer = setTimeout(() => controller.abort(), 10000);",
  "    try {",
  "      const res = await fetch(bundle.check.url, { headers: { Authorization: `Bearer ${bundle.check.apiKey}` }, signal: controller.signal });",
  "      if (res.ok) {",
  "        console.log(`Connection check OK (HTTP ${res.status}).`);",
  "      } else {",
  "        console.error(`Connection check returned HTTP ${res.status}. Verify your API key and hub address.`);",
  "      }",
  "    } catch (err) {",
  "      console.error(`Connection check failed: ${err && err.message ? err.message : String(err)}`);",
  "    } finally {",
  "      clearTimeout(timer);",
  "    }",
  "  }",
  "  for (const step of bundle.nextSteps || []) {",
  "    console.log(`Next: ${step}`);",
  "  }",
  "})().catch((err) => {",
  "  console.error(err && err.message ? err.message : String(err));",
  "  process.exit(1);",
  "});",
].join("\n");

const PYTHON_RUNNER = [
  "import base64, datetime, json, os, platform, re, shutil, subprocess, sys, time, urllib.error, urllib.request",
  "bundle = json.loads(base64.b64decode(os.environ.get(\"PAYLOAD_B64\", \"\")).decode(\"utf-8\"))",
  "home = os.environ.get(\"HOME\") or os.path.expanduser(\"~\")",
  "is_mac = platform.system() == \"Darwin\"",
  "def stamp():",
  "    return datetime.datetime.now().strftime(\"%Y%m%d-%H%M%S\")",
  "def resolve_target(rel_path, mac_path=None):",
  "    return os.path.join(home, mac_path if (is_mac and mac_path) else rel_path)",
  "def backup_file(target):",
  "    if not os.path.exists(target):",
  "        return None",
  "    base = f\"{target}.llmhub-backup-{stamp()}\"",
  "    backup = base",
  "    idx = 1",
  "    while os.path.exists(backup):",
  "        backup = f\"{base}-{idx}\"",
  "        idx += 1",
  "    shutil.copyfile(target, backup)",
  "    os.chmod(backup, 0o600)",
  "    print(f\"Backed up {target} -> {backup}\")",
  "    print(f\"Restore with: cp \\\"{backup}\\\" \\\"{target}\\\"\")",
  "    return backup",
  "def atomic_write(target, content):",
  "    os.makedirs(os.path.dirname(target), mode=0o700, exist_ok=True)",
  "    tmp = f\"{target}.llmhub-tmp-{os.getpid()}-{int(time.time() * 1000)}\"",
  "    try:",
  "        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)",
  "        with os.fdopen(fd, \"w\", encoding=\"utf-8\") as handle:",
  "            handle.write(content)",
  "        os.chmod(tmp, 0o600)",
  "        os.replace(tmp, target)",
  "    except Exception:",
  "        if os.path.exists(tmp):",
  "            os.unlink(tmp)",
  "        raise",
  "def deep_merge(base, patch):",
  "    out = dict(base) if isinstance(base, dict) else {}",
  "    for key, val in patch.items():",
  "        if key in (\"__proto__\", \"constructor\", \"prototype\"):",
  "            continue",
  "        if isinstance(out.get(key), dict) and isinstance(val, dict):",
  "            out[key] = deep_merge(out[key], val)",
  "        else:",
  "            out[key] = val",
  "    return out",
  "def apply_json_merge(target, patch):",
  "    existing = {}",
  "    if os.path.exists(target):",
  "        with open(target, \"r\", encoding=\"utf-8\") as handle:",
  "            raw = handle.read()",
  "        if raw.strip():",
  "            try:",
  "                parsed = json.loads(raw)",
  "            except Exception:",
  "                raise RuntimeError(f\"Existing file {target} is not valid JSON. Refusing to overwrite.\")",
  "            if not isinstance(parsed, dict):",
  "                raise RuntimeError(f\"Existing file {target} must contain a JSON object.\")",
  "            existing = parsed",
  "        backup_file(target)",
  "    merged = deep_merge(existing, patch)",
  "    atomic_write(target, json.dumps(merged, indent=2, ensure_ascii=False) + \"\\n\")",
  "    print(f\"Updated {target}\")",
  "def trim_tail(lines):",
  "    out = list(lines)",
  "    while out and out[-1].strip() == \"\":",
  "        out.pop()",
  "    return out",
  "def apply_toml_upsert(target, op):",
  "    raw = \"\"",
  "    if os.path.exists(target):",
  "        with open(target, \"r\", encoding=\"utf-8\") as handle:",
  "            raw = handle.read()",
  "        backup_file(target)",
  "    preamble = []",
  "    sections = []",
  "    current = None",
  "    for line in (raw.replace(\"\\r\\n\", \"\\n\").split(\"\\n\") if raw else []):",
  "        if re.match(r\"^\\s*\\[[^\\]]+\\]\\s*$\", line):",
  "            current = {\"header\": line.strip(), \"lines\": []}",
  "            sections.append(current)",
  "        elif current is not None:",
  "            current[\"lines\"].append(line)",
  "        else:",
  "            preamble.append(line)",
  "    for key, val in (op.get(\"topLevel\") or {}).items():",
  "        pat = re.compile(r\"^\\s*\" + re.escape(key) + r\"\\s*=\")",
  "        next_line = f\"{key} = {val}\"",
  "        idx = next((i for i, line in enumerate(preamble) if pat.match(line)), -1)",
  "        if idx >= 0:",
  "            preamble[idx] = next_line",
  "        else:",
  "            preamble.insert(0, next_line)",
  "    for sec in (op.get(\"sections\") or []):",
  "        idx = next((i for i, item in enumerate(sections) if item[\"header\"] == sec[\"header\"]), -1)",
  "        next_lines = sec[\"body\"].split(\"\\n\")",
  "        if idx >= 0:",
  "            sections[idx][\"lines\"] = next_lines",
  "        else:",
  "            sections.append({\"header\": sec[\"header\"], \"lines\": next_lines})",
  "    blocks = []",
  "    clean_pre = trim_tail(preamble)",
  "    if clean_pre:",
  "        blocks.append(\"\\n\".join(clean_pre))",
  "    for sec in sections:",
  "        clean_body = trim_tail(sec[\"lines\"])",
  "        blocks.append(sec[\"header\"] + \"\\n\" + \"\\n\".join(clean_body) if clean_body else sec[\"header\"])",
  "    atomic_write(target, \"\\n\\n\".join(blocks) + \"\\n\")",
  "    print(f\"Updated {target}\")",
  "def yaml_item_name(lines):",
  "    for line in lines:",
  "        match = re.match(r\"^\\s*(?:-\\s+)?name:\\s*(.+?)\\s*$\", line)",
  "        if not match:",
  "            continue",
  "        raw = match.group(1)",
  "        if raw.startswith(\"\\\"\") and raw.endswith(\"\\\"\"):",
  "            try:",
  "                return json.loads(raw)",
  "            except Exception:",
  "                return raw[1:-1]",
  "        return raw",
  "    return None",
  "def upsert_yaml_list(content, section_key, entries):",
  "    if not entries:",
  "        return content",
  "    lines = content.replace(\"\\r\\n\", \"\\n\").split(\"\\n\")",
  "    while lines and lines[-1] == \"\":",
  "        lines.pop()",
  "    pat = re.compile(r\"^\" + re.escape(section_key) + r\":\\s*$\")",
  "    start = next((i for i, line in enumerate(lines) if pat.match(line)), -1)",
  "    if start < 0:",
  "        lines.append(f\"{section_key}:\")",
  "        for entry in entries:",
  "            lines.extend(entry[\"block\"].split(\"\\n\"))",
  "        return \"\\n\".join(lines) + \"\\n\"",
  "    end = start + 1",
  "    while end < len(lines) and (lines[end].strip() == \"\" or lines[end][0].isspace() or lines[end].lstrip().startswith(\"-\")):",
  "        end += 1",
  "    body = lines[start + 1:end]",
  "    items = []",
  "    cur = None",
  "    prefix = []",
  "    for line in body:",
  "        if re.match(r\"^\\s*-\\s+\", line):",
  "            cur = [line]",
  "            items.append(cur)",
  "        elif cur is not None:",
  "            cur.append(line)",
  "        elif line.strip() != \"\":",
  "            prefix.append(line)",
  "    for entry in entries:",
  "        next_lines = entry[\"block\"].split(\"\\n\")",
  "        idx = next((i for i, item in enumerate(items) if yaml_item_name(item) == entry[\"name\"]), -1)",
  "        if idx >= 0:",
  "            items[idx] = next_lines",
  "        else:",
  "            items.append(next_lines)",
  "    rebuilt = list(prefix)",
  "    for item in items:",
  "        rebuilt.extend(trim_tail(item))",
  "    merged = lines[:start + 1] + rebuilt + lines[end:]",
  "    return \"\\n\".join(merged) + \"\\n\"",
  "def apply_yaml_upsert(target, op):",
  "    if not os.path.exists(target):",
  "        atomic_write(target, op[\"fallbackContent\"])",
  "        print(f\"Created {target}\")",
  "        return",
  "    with open(target, \"r\", encoding=\"utf-8\") as handle:",
  "        content = handle.read()",
  "    backup_file(target)",
  "    if op.get(\"modelEntry\"):",
  "        content = upsert_yaml_list(content, \"models\", [op[\"modelEntry\"]])",
  "    if op.get(\"mcpEntries\"):",
  "        content = upsert_yaml_list(content, \"mcpServers\", op[\"mcpEntries\"])",
  "    atomic_write(target, content)",
  "    print(f\"Updated {target}\")",
  "def apply_claude_mcp(op):",
  "    if shutil.which(\"claude\"):",
  "        all_ok = True",
  "        for entry in op[\"entries\"]:",
  "            args = [\"claude\", \"mcp\", \"add\", \"--transport\", \"http\", \"--scope\", \"user\", entry[\"name\"], entry[\"url\"]]",
  "            if entry.get(\"authHeader\"):",
  "                args.extend([\"--header\", entry[\"authHeader\"]])",
  "            res = subprocess.run(args, check=False)",
  "            if res.returncode != 0:",
  "                subprocess.run([\"claude\", \"mcp\", \"remove\", entry[\"name\"], \"--scope\", \"user\"], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)",
  "                res = subprocess.run(args, check=False)",
  "            if res.returncode != 0:",
  "                all_ok = False",
  "        if all_ok:",
  "            return",
  "    apply_json_merge(resolve_target(op[\"fallbackPath\"]), op[\"fallbackPatch\"])",
  "try:",
  "    for op in bundle.get(\"ops\", []):",
  "        kind = op[\"kind\"]",
  "        if kind == \"json-merge\":",
  "            apply_json_merge(resolve_target(op[\"relPath\"], op.get(\"macPath\")), op[\"patch\"])",
  "        elif kind == \"toml-upsert\":",
  "            apply_toml_upsert(resolve_target(op[\"relPath\"]), op)",
  "        elif kind == \"yaml-upsert\":",
  "            apply_yaml_upsert(resolve_target(op[\"relPath\"]), op)",
  "        elif kind == \"file-write\":",
  "            target = resolve_target(op[\"relPath\"], op.get(\"macPath\"))",
  "            backup_file(target)",
  "            atomic_write(target, op[\"content\"])",
  "            print(f\"Updated {target}\")",
  "        elif kind == \"claude-mcp\":",
  "            apply_claude_mcp(op)",
  "    check = bundle.get(\"check\")",
  "    if check:",
  "        req = urllib.request.Request(check[\"url\"], headers={\"Authorization\": \"Bearer \" + check[\"apiKey\"]})",
  "        try:",
  "            with urllib.request.urlopen(req, timeout=10) as resp:",
  "                print(f\"Connection check OK (HTTP {resp.status}).\")",
  "        except urllib.error.HTTPError as err:",
  "            print(f\"Connection check returned HTTP {err.code}. Verify your API key and hub address.\", file=sys.stderr)",
  "        except Exception as err:",
  "            print(f\"Connection check failed: {err}\", file=sys.stderr)",
  "    for step in bundle.get(\"nextSteps\", []):",
  "        print(f\"Next: {step}\")",
  "except Exception as err:",
  "    print(str(err), file=sys.stderr)",
  "    sys.exit(1)",
].join("\n");

const POWERSHELL_BODY = [
  "$PayloadJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($PayloadB64))",
  "$Bundle = $PayloadJson | ConvertFrom-Json",
  "$Utf8NoBom = [System.Text.UTF8Encoding]::new($false)",
  "function Resolve-WinTarget([string]$PathTemplate) {",
  "  $expanded = $PathTemplate.Replace(\"%USERPROFILE%\", $env:USERPROFILE).Replace(\"%APPDATA%\", $env:APPDATA)",
  "  return $expanded",
  "}",
  "function Backup-ExistingFile([string]$Target) {",
  "  if (-not (Test-Path -LiteralPath $Target)) { return $null }",
  "  $stamp = Get-Date -Format \"yyyyMMdd-HHmmss\"",
  "  $base = \"$Target.llmhub-backup-$stamp\"",
  "  $backup = $base",
  "  $idx = 1",
  "  while (Test-Path -LiteralPath $backup) { $backup = \"$base-$idx\"; $idx += 1 }",
  "  [System.IO.File]::Copy($Target, $backup, $false)",
  "  Write-Output \"Backed up $Target -> $backup\"",
  "  Write-Output \"Restore with: Copy-Item -Force `\"$backup`\" `\"$Target`\"\"",
  "  return $backup",
  "}",
  "function Write-AtomicFile([string]$Target, [string]$Content) {",
  "  $dir = [System.IO.Path]::GetDirectoryName($Target)",
  "  if ($dir -and -not (Test-Path -LiteralPath $dir)) { [System.IO.Directory]::CreateDirectory($dir) | Out-Null }",
  "  $tmp = \"$Target.llmhub-tmp-$PID-$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())\"",
  "  try {",
  "    [System.IO.File]::WriteAllText($tmp, $Content, $Utf8NoBom)",
  "    Move-Item -LiteralPath $tmp -Destination $Target -Force",
  "  } catch {",
  "    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }",
  "    throw",
  "  }",
  "}",
  "function ConvertTo-OrderedMap($Value) {",
  "  if ($null -eq $Value) { return $null }",
  "  if ($Value -is [System.Collections.IDictionary]) {",
  "    $map = [ordered]@{}",
  "    foreach ($k in $Value.Keys) { $map[$k] = ConvertTo-OrderedMap $Value[$k] }",
  "    return $map",
  "  }",
  "  if ($Value -is [System.Management.Automation.PSCustomObject]) {",
  "    $map = [ordered]@{}",
  "    foreach ($prop in $Value.PSObject.Properties) { $map[$prop.Name] = ConvertTo-OrderedMap $prop.Value }",
  "    return $map",
  "  }",
  "  if ($Value -is [System.Collections.IList]) {",
  "    $list = @()",
  "    foreach ($item in $Value) { $list += ,(ConvertTo-OrderedMap $item) }",
  "    return $list",
  "  }",
  "  return $Value",
  "}",
  "function Merge-OrderedMap($Base, $Patch) {",
  "  $out = [ordered]@{}",
  "  if ($Base -is [System.Collections.IDictionary]) {",
  "    foreach ($k in $Base.Keys) { $out[$k] = $Base[$k] }",
  "  }",
  "  foreach ($k in $Patch.Keys) {",
  "    if ($k -eq \"__proto__\" -or $k -eq \"constructor\" -or $k -eq \"prototype\") { continue }",
  "    $next = $Patch[$k]",
  "    if (($out.Contains($k)) -and ($out[$k] -is [System.Collections.IDictionary]) -and ($next -is [System.Collections.IDictionary])) {",
  "      $out[$k] = Merge-OrderedMap $out[$k] $next",
  "    } else {",
  "      $out[$k] = $next",
  "    }",
  "  }",
  "  return $out",
  "}",
  "function Apply-JsonMerge([string]$Target, $PatchObj) {",
  "  $existing = [ordered]@{}",
  "  if (Test-Path -LiteralPath $Target) {",
  "    $raw = [System.IO.File]::ReadAllText($Target)",
  "    if ($raw.Trim().Length -gt 0) {",
  "      try { $parsed = $raw | ConvertFrom-Json } catch { throw \"Existing file $Target is not valid JSON. Refusing to overwrite.\" }",
  "      $mapped = ConvertTo-OrderedMap $parsed",
  "      if (-not ($mapped -is [System.Collections.IDictionary])) { throw \"Existing file $Target must contain a JSON object.\" }",
  "      $existing = $mapped",
  "    }",
  "    Backup-ExistingFile $Target | Out-Null",
  "  }",
  "  $merged = Merge-OrderedMap $existing (ConvertTo-OrderedMap $PatchObj)",
  "  $json = ($merged | ConvertTo-Json -Depth 20) + \"`n\"",
  "  Write-AtomicFile $Target $json",
  "  Write-Output \"Updated $Target\"",
  "}",
  "function Trim-BlankTail([System.Collections.Generic.List[string]]$Lines) {",
  "  while ($Lines.Count -gt 0 -and $Lines[$Lines.Count - 1].Trim().Length -eq 0) { $Lines.RemoveAt($Lines.Count - 1) }",
  "  return $Lines",
  "}",
  "function Apply-TomlUpsert([string]$Target, $Op) {",
  "  $raw = \"\"",
  "  if (Test-Path -LiteralPath $Target) {",
  "    $raw = [System.IO.File]::ReadAllText($Target)",
  "    Backup-ExistingFile $Target | Out-Null",
  "  }",
  "  $preamble = [System.Collections.Generic.List[string]]::new()",
  "  $sections = [System.Collections.Generic.List[object]]::new()",
  "  $current = $null",
  "  if ($raw.Length -gt 0) {",
  "    foreach ($line in ($raw -replace \"`r`n\", \"`n\").Split(\"`n\")) {",
  "      if ($line -match \"^\\s*\\[[^\\]]+\\]\\s*$\") {",
  "        $current = @{ header = $line.Trim(); lines = [System.Collections.Generic.List[string]]::new() }",
  "        $sections.Add($current)",
  "      } elseif ($null -ne $current) {",
  "        $current.lines.Add($line)",
  "      } else {",
  "        $preamble.Add($line)",
  "      }",
  "    }",
  "  }",
  "  if ($Op.PSObject.Properties[\"topLevel\"] -and $null -ne $Op.topLevel) {",
  "    foreach ($prop in $Op.topLevel.PSObject.Properties) {",
  "      $pat = \"^\\s*\" + [regex]::Escape($prop.Name) + \"\\s*=\"",
  "      $nextLine = \"$($prop.Name) = $($prop.Value)\"",
  "      $idx = -1",
  "      for ($i = 0; $i -lt $preamble.Count; $i += 1) { if ($preamble[$i] -match $pat) { $idx = $i; break } }",
  "      if ($idx -ge 0) { $preamble[$idx] = $nextLine } else { $preamble.Insert(0, $nextLine) }",
  "    }",
  "  }",
  "  if ($Op.PSObject.Properties[\"sections\"] -and $null -ne $Op.sections) {",
  "    foreach ($sec in @($Op.sections)) {",
  "      $nextLines = [System.Collections.Generic.List[string]]::new()",
  "      foreach ($l in $sec.body.Split(\"`n\")) { $nextLines.Add($l) }",
  "      $idx = -1",
  "      for ($i = 0; $i -lt $sections.Count; $i += 1) { if ($sections[$i].header -eq $sec.header) { $idx = $i; break } }",
  "      if ($idx -ge 0) { $sections[$idx].lines = $nextLines } else { $sections.Add(@{ header = $sec.header; lines = $nextLines }) }",
  "    }",
  "  }",
  "  $blocks = [System.Collections.Generic.List[string]]::new()",
  "  $cleanPre = Trim-BlankTail $preamble",
  "  if ($cleanPre.Count -gt 0) { $blocks.Add(($cleanPre -join \"`n\")) }",
  "  foreach ($sec in $sections) {",
  "    $cleanBody = Trim-BlankTail $sec.lines",
  "    if ($cleanBody.Count -gt 0) { $blocks.Add(\"$($sec.header)`n$($cleanBody -join \"`n\")\") } else { $blocks.Add($sec.header) }",
  "  }",
  "  Write-AtomicFile $Target (($blocks -join \"`n`n\") + \"`n\")",
  "  Write-Output \"Updated $Target\"",
  "}",
  "function Get-YamlItemName([string[]]$Lines) {",
  "  foreach ($line in $Lines) {",
  "    if ($line -match \"^\\s*(?:-\\s+)?name:\\s*(.+?)\\s*$\") {",
  "      $raw = $Matches[1]",
  "      if ($raw.StartsWith('\"') -and $raw.EndsWith('\"')) { try { return ($raw | ConvertFrom-Json) } catch { return $raw.Substring(1, $raw.Length - 2) } }",
  "      return $raw",
  "    }",
  "  }",
  "  return $null",
  "}",
  "function Upsert-YamlList([string]$Content, [string]$SectionKey, $Entries) {",
  "  $entryList = @($Entries)",
  "  if ($entryList.Count -eq 0) { return $Content }",
  "  $lines = [System.Collections.Generic.List[string]]::new()",
  "  foreach ($l in ($Content -replace \"`r`n\", \"`n\").Split(\"`n\")) { $lines.Add($l) }",
  "  while ($lines.Count -gt 0 -and $lines[$lines.Count - 1] -eq \"\") { $lines.RemoveAt($lines.Count - 1) }",
  "  $pat = \"^\" + [regex]::Escape($SectionKey) + \":\\s*$\"",
  "  $start = -1",
  "  for ($i = 0; $i -lt $lines.Count; $i += 1) { if ($lines[$i] -match $pat) { $start = $i; break } }",
  "  if ($start -lt 0) {",
  "    $lines.Add(\"${SectionKey}:\")",
  "    foreach ($entry in $entryList) { foreach ($bl in $entry.block.Split(\"`n\")) { $lines.Add($bl) } }",
  "    return ($lines -join \"`n\") + \"`n\"",
  "  }",
  "  $end = $start + 1",
  "  while ($end -lt $lines.Count -and ($lines[$end].Trim() -eq \"\" -or $lines[$end] -match \"^\\s+\" -or $lines[$end] -match \"^\\s*-\")) { $end += 1 }",
  "  $items = [System.Collections.Generic.List[object]]::new()",
  "  $prefix = [System.Collections.Generic.List[string]]::new()",
  "  $cur = $null",
  "  for ($i = $start + 1; $i -lt $end; $i += 1) {",
  "    $line = $lines[$i]",
  "    if ($line -match \"^\\s*-\\s+\") {",
  "      $cur = [System.Collections.Generic.List[string]]::new()",
  "      $cur.Add($line)",
  "      $items.Add($cur)",
  "    } elseif ($null -ne $cur) {",
  "      $cur.Add($line)",
  "    } elseif ($line.Trim() -ne \"\") {",
  "      $prefix.Add($line)",
  "    }",
  "  }",
  "  foreach ($entry in $entryList) {",
  "    $nextLines = [System.Collections.Generic.List[string]]::new()",
  "    foreach ($bl in $entry.block.Split(\"`n\")) { $nextLines.Add($bl) }",
  "    $idx = -1",
  "    for ($i = 0; $i -lt $items.Count; $i += 1) { if ((Get-YamlItemName $items[$i].ToArray()) -eq $entry.name) { $idx = $i; break } }",
  "    if ($idx -ge 0) { $items[$idx] = $nextLines } else { $items.Add($nextLines) }",
  "  }",
  "  $merged = [System.Collections.Generic.List[string]]::new()",
  "  for ($i = 0; $i -le $start; $i += 1) { $merged.Add($lines[$i]) }",
  "  foreach ($p in $prefix) { $merged.Add($p) }",
  "  foreach ($item in $items) { foreach ($il in (Trim-BlankTail $item)) { $merged.Add($il) } }",
  "  for ($i = $end; $i -lt $lines.Count; $i += 1) { $merged.Add($lines[$i]) }",
  "  return ($merged -join \"`n\") + \"`n\"",
  "}",
  "function Apply-YamlUpsert([string]$Target, $Op) {",
  "  if (-not (Test-Path -LiteralPath $Target)) {",
  "    Write-AtomicFile $Target $Op.fallbackContent",
  "    Write-Output \"Created $Target\"",
  "    return",
  "  }",
  "  $content = [System.IO.File]::ReadAllText($Target)",
  "  Backup-ExistingFile $Target | Out-Null",
  "  if ($Op.PSObject.Properties[\"modelEntry\"] -and $null -ne $Op.modelEntry) { $content = Upsert-YamlList $content \"models\" @($Op.modelEntry) }",
  "  if ($Op.PSObject.Properties[\"mcpEntries\"] -and $null -ne $Op.mcpEntries -and @($Op.mcpEntries).Count -gt 0) { $content = Upsert-YamlList $content \"mcpServers\" @($Op.mcpEntries) }",
  "  Write-AtomicFile $Target $content",
  "  Write-Output \"Updated $Target\"",
  "}",
  "function Apply-ClaudeMcp($Op) {",
  "  $cmd = Get-Command claude -ErrorAction SilentlyContinue",
  "  if ($null -ne $cmd) {",
  "    $allOk = $true",
  "    foreach ($entry in @($Op.entries)) {",
  "      $args = @(\"mcp\", \"add\", \"--transport\", \"http\", \"--scope\", \"user\", $entry.name, $entry.url)",
  "      if ($entry.PSObject.Properties[\"authHeader\"] -and $entry.authHeader) { $args += @(\"--header\", $entry.authHeader) }",
  "      & claude @args",
  "      if ($LASTEXITCODE -ne 0) {",
  "        & claude mcp remove $entry.name --scope user 2>$null",
  "        & claude @args",
  "      }",
  "      if ($LASTEXITCODE -ne 0) { $allOk = $false }",
  "    }",
  "    if ($allOk) { return }",
  "  }",
  "  Apply-JsonMerge (Resolve-WinTarget $Op.winFallbackPath) $Op.fallbackPatch",
  "}",
  "foreach ($op in @($Bundle.ops)) {",
  "  switch ($op.kind) {",
  "    \"json-merge\" { Apply-JsonMerge (Resolve-WinTarget $op.winPath) $op.patch }",
  "    \"toml-upsert\" { Apply-TomlUpsert (Resolve-WinTarget $op.winPath) $op }",
  "    \"yaml-upsert\" { Apply-YamlUpsert (Resolve-WinTarget $op.winPath) $op }",
  "    \"file-write\" {",
  "      $target = Resolve-WinTarget $op.winPath",
  "      Backup-ExistingFile $target | Out-Null",
  "      Write-AtomicFile $target $op.content",
  "      Write-Output \"Updated $target\"",
  "    }",
  "    \"claude-mcp\" { Apply-ClaudeMcp $op }",
  "  }",
  "}",
  "if ($Bundle.PSObject.Properties[\"check\"] -and $null -ne $Bundle.check) {",
  "  try {",
  "    $resp = Invoke-WebRequest -Uri $Bundle.check.url -Headers @{ Authorization = \"Bearer $($Bundle.check.apiKey)\" } -TimeoutSec 10 -UseBasicParsing",
  "    Write-Output \"Connection check OK (HTTP $($resp.StatusCode)).\"",
  "  } catch {",
  "    Write-Error \"Connection check failed: $($_.Exception.Message)\" -ErrorAction Continue",
  "  }",
  "}",
  "if ($Bundle.PSObject.Properties[\"nextSteps\"] -and $null -ne $Bundle.nextSteps) {",
  "  foreach ($step in @($Bundle.nextSteps)) {",
  "    Write-Output \"Next: $step\"",
  "  }",
  "}",
].join("\n");

export function renderSetupScript(plan: SetupPlan, shell: SetupShell): string {
  const bundle = buildBundle(plan);
  const b64 = encodeBase64Utf8(JSON.stringify(bundle));
  if (shell === "ps1") {
    return [
      "Set-StrictMode -Version Latest",
      "$ErrorActionPreference = 'Stop'",
      `$PayloadB64 = '${b64}'`,
      POWERSHELL_BODY,
      "",
    ].join("\n");
  }
  return [
    "#!/usr/bin/env sh",
    "set -eu",
    "umask 077",
    `PAYLOAD_B64='${b64}'`,
    "export PAYLOAD_B64",
    "if command -v node >/dev/null 2>&1; then",
    `  node -e '${NODE_RUNNER}'`,
    "elif command -v python3 >/dev/null 2>&1; then",
    `  python3 -c '${PYTHON_RUNNER}'`,
    "else",
    "  printf '%s\\n' 'Error: node or python3 is required to safely merge configuration files without overwriting existing settings.' >&2",
    "  exit 1",
    "fi",
    "",
  ].join("\n");
}
