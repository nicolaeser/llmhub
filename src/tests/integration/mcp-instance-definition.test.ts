import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, afterAll, beforeAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { rememberedInstanceConnection } from "@/lib/mcp/instance-connections";
import { instanceBoundTools } from "@/lib/mcp/instance-arg";
import { createMcpInstance, testMcpInstance } from "@/lib/mcp/instances";
import { refreshMcpServer, refreshToolsFromInstance } from "@/lib/mcp/server-probe";
import { bindTools } from "@/lib/mcp/tool-names";
import { createExecutor, loadMcpServers } from "@/lib/mcp/toolset";
import { guardedFetch } from "@/lib/mcp/transport";
import type { JsonMap } from "@/types/gateway";
import { closeDatabase, uniqueName } from "./support/database";
import { sessionOf, TestData } from "./support/fixtures";

const LEGACY_VERSION = "2025-06-18";
const MODERN_VERSION = "2026-07-28";

let origin = "";
const data = new TestData();
const serverIds: string[] = [];

function reply(res: ServerResponse, status: number, body: JsonMap | null) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body ? JSON.stringify(body) : "");
}

function toolsOf(host: string): JsonMap[] {
  return [
    { name: `${host}_list`, description: `Lists ${host}.`, inputSchema: { type: "object", properties: {} } },
    { name: `${host}_get`, description: `Reads ${host}.`, inputSchema: { type: "object", properties: { id: { type: "string" } } } },
  ];
}

function answer(req: IncomingMessage, res: ServerResponse, raw: string) {
  const [, era = "", host = ""] = new URL(req.url ?? "/", origin).pathname.split("/");
  const body = JSON.parse(raw || "{}") as JsonMap;
  const method = String(body.method ?? "");
  if (era === "legacy") {
    if (method === "server/discover")
      return reply(res, 200, { jsonrpc: "2.0", id: body.id as number, error: { code: -32601, message: "Method not found" } });
    if (method === "initialize") {
      return reply(res, 200, {
        jsonrpc: "2.0",
        id: body.id as number,
        result: { protocolVersion: LEGACY_VERSION, capabilities: { tools: {} }, serverInfo: { name: host } },
      });
    }
    if (method.startsWith("notifications/")) return reply(res, 202, null);
  } else if (method === "server/discover") {
    return reply(res, 200, {
      jsonrpc: "2.0",
      id: body.id as number,
      result: {
        resultType: "complete",
        supportedVersions: [MODERN_VERSION],
        capabilities: { tools: {} },
        _meta: { "io.modelcontextprotocol/serverInfo": { name: host } },
      },
    });
  }
  if (method === "tools/list")
    return reply(res, 200, { jsonrpc: "2.0", id: body.id as number, result: { resultType: "complete", tools: toolsOf(host) } });
  if (method === "tools/call") {
    return reply(res, 200, {
      jsonrpc: "2.0",
      id: body.id as number,
      result: { resultType: "complete", content: [{ type: "text", text: `${host} answered` }] },
    });
  }
  return reply(res, 200, { jsonrpc: "2.0", id: body.id as number, error: { code: -32601, message: "Method not found" } });
}

const upstream = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += String(chunk);
  if (req.method !== "POST") return reply(res, 405, null);
  answer(req, res, raw);
});

beforeAll(async () => {
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const id of serverIds) await db.orm.public.McpServer.where({ id }).deleteAndCount();
  await data.cleanup();
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
  await closeDatabase();
});

async function remoteServer(credentialMode: string, tools: JsonMap[]) {
  const created = await db.orm.public.McpServer.create({
    name: uniqueName("pve").slice(0, 40),
    url: `${origin}/modern/main`,
    internal: true,
    global: true,
    globalAccess: "all",
    template: credentialMode === "company",
    credentialMode,
    transport: "streamable_http",
    protocolVersion: MODERN_VERSION,
    tools: JSON.parse(JSON.stringify(tools)),
    refreshedAt: new Date("2026-01-01T00:00:00Z"),
  });
  serverIds.push(created.id);
  return created;
}

function definitionOf(id: string) {
  return db.orm.public.McpServer.where({ id }).select("tools", "transport", "protocolVersion", "refreshedAt", "lastError").firstOrThrow();
}

function instanceInput(serverId: string, orgId: string | null, name: string, path: string) {
  return { serverId, orgId, name, description: "", enabled: true, baseUrl: `${origin}${path}`, authType: "none", authHeader: "", secret: "" };
}

test("instance tests and calls record only instance health and their own connection, never the server definition", async () => {
  const platform = sessionOf(await data.user(), { owner: true });
  const server = await remoteServer("shared", toolsOf("main"));
  const before = await definitionOf(server.id);

  const legacy = await runAsPrincipal(platform, () => createMcpInstance(instanceInput(server.id, null, "Legacy Host", "/legacy/edge")));
  assert.equal(legacy.test?.connected, true);
  assert.deepEqual(
    legacy.test?.tools.map((tool) => tool.name),
    ["edge_list", "edge_get"],
  );
  assert.equal(legacy.instance.lastError, "");
  assert.ok(legacy.instance.checkedAt);
  assert.deepEqual(await definitionOf(server.id), before);
  assert.deepEqual(rememberedInstanceConnection(legacy.instance.id, `${origin}/legacy/edge`), {
    transport: "streamable_http",
    protocolVersion: LEGACY_VERSION,
  });

  const retested = await runAsPrincipal(platform, () => testMcpInstance({ serverId: server.id, instanceId: legacy.instance.id }));
  assert.equal(retested.connected, true);
  assert.deepEqual(await definitionOf(server.id), before);

  const broken = await runAsPrincipal(platform, () =>
    createMcpInstance({ ...instanceInput(server.id, null, "Gone Host", ""), baseUrl: "http://127.0.0.1:1/gone" }),
  );
  assert.equal(broken.test?.connected, false);
  assert.ok(broken.instance.lastError);
  assert.equal((await definitionOf(server.id)).lastError, "");

  const loaded = await loadMcpServers({ orgId: "", teamId: "", projectId: "", memberId: "", keyId: "", userId: platform.user.id });
  const connections = loaded.connections.get(server.id) ?? [];
  const tools = instanceBoundTools(bindTools(loaded.servers.filter((entry) => entry.serverId === server.id)), () => connections);
  const listTool = tools.find((tool) => tool.tool.name === "main_list")!;
  assert.ok(listTool.instanceArg);
  const remembered: string[] = [];
  const executor = createExecutor(
    loaded.records,
    guardedFetch,
    async (record) => {
      remembered.push(record.instanceId ?? "server");
    },
    null,
    {},
    loaded.connections,
  );
  try {
    const result = await executor.call(listTool, { [listTool.instanceArg!]: legacy.instance.slug }, AbortSignal.timeout(10_000));
    assert.deepEqual(result, { text: "edge answered", isError: false });
  } finally {
    await executor.close();
  }
  assert.deepEqual(remembered, []);
  assert.deepEqual(await definitionOf(server.id), before);
});

test("only a platform manager replaces the tool list from one instance, and the server's own reload restores it", async () => {
  const platform = sessionOf(await data.user(), { owner: true });
  const org = await data.org();
  const admin = sessionOf(await data.user({ orgId: org.id }), { permissions: ["mcp:read", "mcp:install"] });
  const server = await remoteServer("company", []);
  const before = await definitionOf(server.id);

  const company = await runAsPrincipal(admin, () => createMcpInstance(instanceInput(server.id, org.id, "Acme Host", "/legacy/acme")));
  assert.equal(company.test?.connected, true);
  assert.deepEqual(await definitionOf(server.id), before);
  assert.deepEqual(before.tools, []);

  await assert.rejects(
    runAsPrincipal(admin, () => refreshToolsFromInstance({ serverId: server.id, instanceId: company.instance.id })),
    /FORBIDDEN/,
  );
  const refreshed = await runAsPrincipal(platform, () => refreshToolsFromInstance({ serverId: server.id, instanceId: company.instance.id }));
  assert.equal(refreshed.test.connected, true);
  assert.equal(refreshed.test.instanceId, company.instance.id);
  assert.deepEqual(
    refreshed.server.tools.map((tool) => tool.name),
    ["acme_list", "acme_get"],
  );
  const after = await definitionOf(server.id);
  assert.deepEqual([after.transport, after.protocolVersion], [before.transport, before.protocolVersion]);
  assert.ok(after.refreshedAt && after.refreshedAt > before.refreshedAt!);
  const audit = await db.orm.public.GatewayAuditLog.where({ objectId: server.id, action: "mcp_server.refresh" }).select("afterJson").first();
  assert.match(JSON.stringify(audit?.afterJson ?? {}), new RegExp(company.instance.id));
  await assert.rejects(
    runAsPrincipal(platform, () => refreshToolsFromInstance({ serverId: server.id, instanceId: "missing-instance" })),
    /NOT_FOUND/,
  );

  const shared = await remoteServer("shared", toolsOf("stale"));
  const platformInstance = await runAsPrincipal(platform, () => createMcpInstance(instanceInput(shared.id, null, "Edge", "/legacy/edge")));
  await runAsPrincipal(platform, () => refreshToolsFromInstance({ serverId: shared.id, instanceId: platformInstance.instance.id }));
  assert.deepEqual(
    ((await definitionOf(shared.id)).tools as JsonMap[]).map((tool) => tool.name),
    ["edge_list", "edge_get"],
  );
  const reloaded = await runAsPrincipal(platform, () => refreshMcpServer(shared.id));
  assert.deepEqual(
    reloaded.server.tools.map((tool) => tool.name),
    ["main_list", "main_get"],
  );
});
