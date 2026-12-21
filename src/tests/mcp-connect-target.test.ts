import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  connectHref,
  connectParams,
  connectTargetOf,
  defaultTokenName,
  entryNameOf,
  serverSlugs,
  targetPath,
  tokenPrefix,
} from "@/app/(app)/mcp/_components/connect-target";

test("the connect parameter names a server, the system endpoint, or the knowledge endpoint", () => {
  assert.equal(connectTargetOf(null, null), null);
  assert.equal(connectTargetOf("  ", "vs_a"), null);
  assert.deepEqual(connectTargetOf("srv_gh", "vs_a"), { kind: "server", serverId: "srv_gh" });
  assert.deepEqual(connectTargetOf("mcpsys", "vs_a"), { kind: "system" });
  assert.deepEqual(connectTargetOf("kb", null), { kind: "kb", storeId: null });
  assert.deepEqual(connectTargetOf("kb", " vs_a "), { kind: "kb", storeId: "vs_a" });
});

test("targets round-trip through the query and map to their own MCP path", () => {
  for (const target of [
    { kind: "server", serverId: "srv_gh" },
    { kind: "system" },
    { kind: "kb", storeId: null },
    { kind: "kb", storeId: "vs_a" },
  ] as const) {
    const params = connectParams(target);
    assert.deepEqual(connectTargetOf(params.connect, params.store), target);
  }
  assert.deepEqual(connectParams(null), { connect: null, store: null });
  assert.equal(connectHref({ kind: "kb", storeId: "vs_a" }), "/mcp?connect=kb&store=vs_a");
  assert.equal(connectHref({ kind: "server", serverId: "srv gh" }), "/mcp?connect=srv+gh");
  assert.equal(targetPath({ kind: "server", serverId: "srv_gh" }), "/api/v1/mcp/srv_gh");
  assert.equal(targetPath({ kind: "system" }), "/api/v1/mcpsys");
  assert.equal(targetPath({ kind: "kb", storeId: null }), "/api/v1/mcpkb");
  assert.equal(targetPath({ kind: "kb", storeId: "vs_a" }), "/api/v1/mcpkb/vs_a");
});

test("entry names follow the hub's own slugs, one per server", () => {
  const slugs = serverSlugs([
    { id: "a", name: "GitHub" },
    { id: "b", name: "github" },
    { id: "c", name: "Knowledge" },
    { id: "d", name: "LLMHub System" },
  ]);
  assert.equal(slugs.get("a"), "github");
  assert.equal(slugs.get("b"), "github-2");
  assert.equal(slugs.get("c"), "knowledge-2");
  assert.equal(slugs.get("d"), "llmhub-system-2");
  const names = { slugs, storeName: "Product Docs" };
  assert.equal(entryNameOf({ kind: "server", serverId: "b" }, names), "github-2");
  assert.equal(entryNameOf({ kind: "server", serverId: "gone" }, names), "server");
  assert.equal(entryNameOf({ kind: "system" }, names), "llmhub-system");
  assert.equal(entryNameOf({ kind: "kb", storeId: null }, names), "knowledge");
  assert.equal(entryNameOf({ kind: "kb", storeId: "vs_a" }, names), "kb-product-docs");
});

test("quick tokens get a readable name and the recognized card shows only the ends of the secret", () => {
  assert.equal(defaultTokenName("Cursor", "GitHub"), "Cursor · GitHub");
  assert.equal(defaultTokenName("Claude Code", "x".repeat(100)).length, 80);
  assert.equal(tokenPrefix(" sk-mcp-abcdefghijklmnopqrstuvwxyz "), "sk-mcp-abc…wxyz");
  assert.equal(tokenPrefix("short"), "short");
});
