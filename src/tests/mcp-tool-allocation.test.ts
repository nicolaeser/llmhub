import assert from "node:assert/strict";
import { test } from "bun:test";
import { chatInjection } from "@/lib/mcp/diagnose";
import { effectiveServers } from "@/lib/mcp/resolve";
import { allocateTools, bindServerTools, MAX_MCP_TOOLS } from "@/lib/mcp/tool-names";
import { reportDroppedTools } from "@/lib/mcp/toolset";
import type { McpEffectiveServer, McpToolSpec } from "@/types/mcp";

function tools(prefix: string, count: number): McpToolSpec[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `${prefix}_${String(index).padStart(4, "0")}`,
    title: "",
    description: "",
    inputSchema: { type: "object" },
    action: "read",
  }));
}

function server(id: string, count: number, pinned?: string[]): McpEffectiveServer {
  return { serverId: id, serverName: id, tools: tools(id, count), ...(pinned ? { pinned } : {}) };
}

function perServer(bound: { serverId: string }[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const tool of bound) counts[tool.serverId] = (counts[tool.serverId] ?? 0) + 1;
  return counts;
}

test("one server with a thousand tools no longer takes every slot from the others", () => {
  const binding = allocateTools([server("big", 1_000), server("small", 5), server("mid", 60)]);
  assert.equal(binding.tools.length, MAX_MCP_TOOLS);
  assert.deepEqual(perServer(binding.tools), { big: 63, small: 5, mid: 60 });
  assert.deepEqual(
    binding.dropped.map((entry) => [entry.serverId, entry.offered, entry.kept, entry.dropped.length]),
    [["big", 1_000, 63, 937]],
  );
  assert.equal(binding.dropped[0]!.dropped[0], "big_0063");
});

test("equal shares are deterministic, keep catalog order, and unused shares go to servers that still have tools", () => {
  const servers = [server("a", 100), server("b", 100), server("c", 10)];
  const first = allocateTools(servers);
  assert.deepEqual(perServer(first.tools), { a: 59, b: 59, c: 10 });
  assert.deepEqual(
    allocateTools(servers).tools.map((tool) => tool.name),
    first.tools.map((tool) => tool.name),
  );
  const names = first.tools.map((tool) => tool.tool.name);
  assert.deepEqual(names.slice(0, 3), ["a_0000", "a_0001", "a_0002"]);
  assert.equal(names[59], "b_0000");
  assert.deepEqual(perServer(allocateTools([server("a", 40), server("b", 40)]).tools), { a: 40, b: 40 });
  assert.deepEqual(allocateTools([server("a", 40), server("b", 40)]).dropped, []);
  assert.deepEqual(perServer(allocateTools(servers, [], 3).tools), { a: 1, b: 1, c: 1 });
});

test("explicitly picked tools are placed before any fair share", () => {
  const picked = ["big_0900", "big_0901", "big_0902"];
  const binding = allocateTools([server("big", 1_000, picked), server("other", 200)], [], 10);
  const kept = binding.tools.map((tool) => tool.tool.name);
  assert.ok(picked.every((name) => kept.includes(name)));
  assert.deepEqual(perServer(binding.tools), { big: 5, other: 5 });
  assert.deepEqual(kept.slice(0, 5), ["big_0000", "big_0001", "big_0900", "big_0901", "big_0902"]);
  const crowded = allocateTools(
    [
      server(
        "x",
        20,
        tools("x", 20).map((tool) => tool.name),
      ),
      server(
        "y",
        20,
        tools("y", 20).map((tool) => tool.name),
      ),
    ],
    [],
    6,
  );
  assert.deepEqual(perServer(crowded.tools), { x: 3, y: 3 });
});

test("rule extra tools and a restricted server's allowlist become pinned tools", () => {
  const catalog = tools("srv", 5).map((tool, index) => ({ ...tool, action: index < 3 ? ("read" as const) : ("write" as const) }));
  const chain = { orgId: "org", teamId: "", projectId: "", memberId: "", keyId: "" };
  const [granted] = effectiveServers(
    [{ id: "srv", name: "srv", defaultAccess: "none", enabled: true, toolsRestricted: false, allowedTools: [], tools: catalog }],
    [
      {
        serverId: "srv",
        orgId: "org",
        teamId: null,
        projectId: null,
        memberId: null,
        userId: null,
        keyId: null,
        access: "read",
        extraTools: ["srv_0004"],
        blockedTools: [],
      },
    ],
    chain,
  );
  assert.deepEqual(granted?.pinned, ["srv_0004"]);
  const [restricted] = effectiveServers(
    [
      {
        id: "srv",
        name: "srv",
        defaultAccess: "all",
        enabled: true,
        toolsRestricted: true,
        allowedTools: ["srv_0001", "srv_0003"],
        tools: catalog,
      },
    ],
    [],
    chain,
  );
  assert.deepEqual(restricted?.pinned, ["srv_0001", "srv_0003"]);
  const [plain] = effectiveServers(
    [{ id: "srv", name: "srv", defaultAccess: "all", enabled: true, toolsRestricted: false, allowedTools: [], tools: catalog }],
    [],
    chain,
  );
  assert.equal(plain?.pinned, undefined);
});

test("caller tool names still win and a colliding hub tool gets a hashed name", () => {
  const binding = allocateTools([server("s", 2)], ["hub__s__s_0000"]);
  assert.equal(binding.tools.length, 2);
  assert.notEqual(binding.tools[0]!.name, "hub__s__s_0000");
});

test("the per-server endpoint keeps up to a thousand tools", () => {
  assert.equal(bindServerTools(server("big", 1_000)).length, 1_000);
});

test("dropped tools are logged once per caller and set until the report window passes", () => {
  const dropped = allocateTools([server("big", 300), server("small", 2)]).dropped;
  assert.equal(reportDroppedTools("key-1", dropped, 1_000), true);
  assert.equal(reportDroppedTools("key-1", dropped, 2_000), false);
  assert.equal(reportDroppedTools("key-2", dropped, 2_000), true);
  assert.equal(reportDroppedTools("key-1", dropped, 1_000 + 16 * 60_000), true);
});

test("the access diagnosis reports how many of a server's tools reach chat requests", () => {
  const servers = [server("big", 1_000), server("small", 5)];
  assert.deepEqual(chatInjection(servers, "small"), { limit: MAX_MCP_TOOLS, servers: 2, offered: 5, injected: 5, dropped: [] });
  const big = chatInjection(servers, "big")!;
  assert.deepEqual([big.offered, big.injected, big.dropped.length], [1_000, 123, 877]);
  assert.equal(chatInjection(servers, "missing"), undefined);
});
