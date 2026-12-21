import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { claudeTierModels, toolGuide } from "@/components/connect/connect-guides";

test("the Claude Code guide pins each Claude tier to the newest matching hub model", () => {
  const models = [
    "claude-opus-4-8",
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-sonnet-5-5",
    "claude-haiku-4-5-20251001",
    "claude-haiku-4-5",
    "api/claude-fable-5-2",
    "claude-opus-5-5-fast",
    "gpt-5.5",
  ];
  assert.deepEqual(claudeTierModels(models), [
    ["ANTHROPIC_DEFAULT_OPUS_MODEL", "claude-opus-5-5"],
    ["ANTHROPIC_DEFAULT_SONNET_MODEL", "claude-sonnet-5-5"],
    ["ANTHROPIC_DEFAULT_HAIKU_MODEL", "claude-haiku-4-5"],
  ]);
  assert.deepEqual(claudeTierModels(["gpt-5.5"]), []);

  const guide = toolGuide("claudeCode", {
    origin: "https://hub.example",
    route: "subscription",
    key: "sk-hub-…",
    model: "claude-opus-5-5",
    models,
    shell: "posix",
    sdk: "anthropic",
  });
  const settings = JSON.parse(guide.steps[0]!.code!.text) as { env: Record<string, string> };
  assert.deepEqual(Object.keys(settings.env), [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_USE_GATEWAY",
    "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  ]);
  assert.equal(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-opus-5-5");
  assert.equal(settings.env.ANTHROPIC_DEFAULT_FABLE_MODEL, undefined);
  assert.match(guide.steps[0]!.alt!.code.text, /export ANTHROPIC_DEFAULT_SONNET_MODEL="claude-sonnet-5-5"/);
});

test("the Claude Code and Claude Desktop guides keep auto mode server checks on and name the minimum versions", () => {
  const values = {
    origin: "https://hub.example",
    route: "subscription",
    key: "sk-hub-…",
    model: "claude-opus-5-5",
    models: ["claude-opus-5-5"],
    shell: "posix",
    sdk: "anthropic",
  } as const;
  const serverCheckOverrides =
    /CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS|CLAUDE_CODE_AUTO_MODE_SERVER|inferenceGatewayAutoModeServerChecks|autoModeEnabled/;

  const code = toolGuide("claudeCode", values);
  for (const step of code.steps) {
    assert.doesNotMatch(step.code?.text ?? "", serverCheckOverrides);
    assert.doesNotMatch(step.alt?.code.text ?? "", serverCheckOverrides);
  }
  assert.ok(code.notes.includes("autoMode"));

  const desktop = toolGuide("claudeDesktop", values);
  const config = JSON.parse(desktop.steps[0]!.code!.text) as Record<string, unknown>;
  assert.deepEqual(Object.keys(config), [
    "inferenceProvider",
    "inferenceGatewayBaseUrl",
    "inferenceGatewayApiKey",
    "inferenceGatewayAuthScheme",
  ]);
  assert.ok(desktop.notes.includes("autoMode"));

  for (const locale of ["en", "de"]) {
    const messages = JSON.parse(readFileSync(path.join(process.cwd(), "lang", locale, "Connect.json"), "utf8")) as {
      tools: Record<string, { notes: Record<string, string> }>;
    };
    assert.match(messages.tools.claudeCode!.notes.autoMode!, /2\.1\.345/);
    assert.match(messages.tools.claudeDesktop!.notes.autoMode!, /19\.9903\.1/);
  }
});
