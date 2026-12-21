import assert from "node:assert/strict";
import { test } from "bun:test";
import { movedConnectTarget } from "@/app/(app)/developer/_components/moved-connect";

const target = (query: string) => movedConnectTarget(new URLSearchParams(query));

test("old MCP and knowledge connect links move to the MCP page", () => {
  assert.equal(target("tab=connect&mode=mcp"), "/mcp");
  assert.equal(target("mode=mcp&auth=oauth"), "/mcp");
  assert.equal(target("tab=connect&mode=knowledge&store=vs_abc123"), "/mcp?connect=kb&store=vs_abc123");
  assert.equal(target("mode=knowledge"), "/mcp?connect=kb");
  assert.equal(target("mode=knowledge&store=..%2Fsettings"), "/mcp?connect=kb");
});

test("model connect links and other tabs stay on the developer page", () => {
  assert.equal(target(""), null);
  assert.equal(target("tab=connect"), null);
  assert.equal(target("tab=connect&tool=cursor"), null);
  assert.equal(target("mode=models"), null);
  assert.equal(target("tab=api&mode=mcp"), null);
  assert.equal(target("tab=playground&mode=knowledge"), null);
});
