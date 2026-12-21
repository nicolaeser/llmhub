import assert from "node:assert/strict";
import { test } from "bun:test";
import type { McpCallContext } from "@/lib/mcp/endpoint";
import { confirmedArgs } from "@/lib/mcp/system/endpoint";
import { SYSTEM_TOOLS } from "@/lib/mcp/system/registry";
import type { JsonMap } from "@/types/gateway";

function toolNamed(name: string) {
  const tool = SYSTEM_TOOLS.find((item) => item.name === name);
  assert.ok(tool, name);
  return tool;
}

function context(answer: JsonMap | null, asked: JsonMap[] = [], elicits = true): McpCallContext {
  return {
    protocolVersion: "2025-06-18",
    clientCapabilities: elicits ? { elicitation: {} } : {},
    elicitation: elicits ? "inline" : null,
    reportsProgress: false,
    progress() {},
    log() {},
    async elicit(_key, params) {
      asked.push(params);
      return answer;
    },
    canElicit: () => elicits,
  } as McpCallContext;
}

test("a destructive system tool asks the user through elicitation and continues only on accept", async () => {
  const revoke = toolNamed("manage_revoke_key");
  const asked: JsonMap[] = [];
  assert.deepEqual(await confirmedArgs(revoke, { id: "key1" }, context({ action: "accept", content: {} }, asked)), {
    id: "key1",
    confirm: true,
  });
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.mode, "form");
  assert.match(String(asked[0]!.message), /key1/);
  assert.equal(await confirmedArgs(revoke, { id: "key1" }, context({ action: "decline" })), null);
  assert.equal(await confirmedArgs(revoke, { id: "key1" }, context({ action: "cancel" })), null);
});

test("without elicitation, with confirm already set, or for tools without confirm the arguments pass unchanged", async () => {
  const revoke = toolNamed("manage_revoke_key");
  const asked: JsonMap[] = [];
  assert.deepEqual(await confirmedArgs(revoke, { id: "key1" }, context(null, asked, false)), { id: "key1" });
  assert.deepEqual(await confirmedArgs(revoke, { id: "key1" }), { id: "key1" });
  assert.deepEqual(await confirmedArgs(revoke, { id: "key1", confirm: true }, context({ action: "decline" }, asked)), {
    id: "key1",
    confirm: true,
  });
  assert.deepEqual(await confirmedArgs(revoke, { id: "key1" }, context(null, asked)), { id: "key1" });
  const read = toolNamed("manage_list_keys");
  assert.deepEqual(await confirmedArgs(read, {}, context({ action: "decline" }, asked)), {});
  assert.equal(asked.length, 1);
});
