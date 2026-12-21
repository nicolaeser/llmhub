import { recordedDb } from "./support/recorded-db";
import { sessionRow, signedIn } from "./support/console-session";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { seal } from "@/lib/crypto";
import { exportHostedOpenApi, loadHostedTools, updateHostedConnection, verifyHostedServer } from "@/lib/mcp/hosted-manage";
import type { JsonMap } from "@/types/gateway";
import type { McpFetch } from "@/types/mcp";

const TOKEN = ["tok", "en-123"].join("");

function hostedTool(name: string, method: string, path: string, action: string, required: string[] = []) {
  return {
    name,
    title: "",
    description: "",
    action,
    method,
    path,
    query: [],
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(required.map((arg) => [arg, { type: "string" }])),
      ...(required.length ? { required } : {}),
    },
  };
}

function hostedRow(overrides: Record<string, unknown> = {}) {
  const tools = [
    hostedTool("list_pets", "GET", "/pets", "read"),
    hostedTool("get_pet", "GET", "/pets/{petId}", "read", ["petId"]),
    hostedTool("delete_pet", "DELETE", "/pets/{petId}", "delete", ["petId"]),
  ];
  return {
    id: "srv1",
    name: "Pet Store",
    description: "Pets",
    url: "https://api.example.com/v1",
    authType: "bearer",
    authHeader: "",
    authSecret: seal(TOKEN),
    oauthGrant: "authorization_code",
    oauthClientId: "",
    oauthScopes: "",
    transport: "streamable_http",
    protocolVersion: "",
    kind: "hosted",
    spec: { headers: { "X-Version": "2" }, tools },
    internal: false,
    enabled: true,
    global: true,
    globalAccess: "all",
    template: false,
    credentialMode: "shared",
    credentialFallback: "none",
    toolsRestricted: false,
    allowedTools: [],
    tools: tools.map(({ name, title, description, inputSchema, action }) => ({ name, title, description, inputSchema, action })),
    toolActions: {},
    oauthLogin: null,
    installations: [],
    userCredentials: [],
    assignments: [],
    refreshedAt: null,
    lastError: "",
    updatedAt: new Date(),
    ...overrides,
  };
}

test("verification and tool details refuse callers without mcp:manage before reading servers", async () => {
  for (const call of [
    () => verifyHostedServer({ serverId: "srv1" }),
    () => loadHostedTools({ serverId: "srv1" }),
    () => exportHostedOpenApi({ serverId: "srv1" }, "json"),
    () => updateHostedConnection({ serverId: "srv1", headers: {}, session: null }),
  ]) {
    await signedIn();
    recordedDb.reset({ Session: { first: () => sessionRow(["mcp:read"]) } });
    await assert.rejects(call(), /FORBIDDEN/);
    assert.deepEqual(
      recordedDb.calls.filter((entry) => entry.model !== "Session").map((entry) => `${entry.model}.${entry.method}`),
      [],
    );
  }
});

test("verification stores results in the spec, keeps other spec fields, and audits counts only", async () => {
  await signedIn();
  recordedDb.reset({
    Session: { first: () => sessionRow(["mcp:read", "mcp:manage"]) },
    McpServer: { first: () => hostedRow() },
  });
  const requests: string[] = [];
  const fetchImpl: McpFetch = async (url, init) => {
    requests.push(
      `${init.method} ${new URL(url).pathname} ${init.headers.Authorization === `Bearer ${TOKEN}`} ${init.headers["X-Version"] ?? ""}`,
    );
    if (url.endsWith("/v1/pets")) return Response.json([{ id: "p-1", name: "Private Name" }]);
    return Response.json({ id: "p-1", name: "Private Name", age: 3 });
  };
  const result = await verifyHostedServer({ serverId: "srv1" }, { fetchFor: () => fetchImpl, at: () => new Date("2026-12-16T10:00:00.000Z") });
  assert.deepEqual(requests, ["GET /v1/pets true 2", "GET /v1/pets/p-1 true 2"]);
  assert.equal(result.summary.passed, 2);
  assert.equal(result.summary.skipped, 1);
  assert.equal(result.summary.inferred, 1);

  const [update] = recordedDb.called("McpServer", "updateAndCount");
  const data = update!.data as { spec: JsonMap; tools: JsonMap[] };
  assert.deepEqual(data.spec.headers, { "X-Version": "2" });
  const stored = data.spec.tools as JsonMap[];
  assert.deepEqual(stored[0]!.verification, { status: "passed", httpStatus: 200, at: "2026-12-16T10:00:00.000Z" });
  assert.equal(stored[0]!.response, undefined);
  assert.deepEqual((stored[1]!.response as JsonMap).outputSchema, {
    type: "object",
    properties: { id: { type: ["string", "null"] }, name: { type: ["string", "null"] }, age: { type: ["number", "null"] } },
  });
  assert.equal(stored[2]!.verification, undefined);
  assert.ok(!JSON.stringify(data).includes("Private Name"));
  assert.equal(data.tools.length, 3);

  const [audit] = recordedDb.called("GatewayAuditLog", "create");
  const entry = audit!.data as { action: string; afterJson: string };
  assert.equal(entry.action, "mcp_server.verify");
  assert.ok(!JSON.stringify(entry).includes("Private Name"));
  assert.ok(!JSON.stringify(entry).includes("p-1"));
  const after = JSON.parse(entry.afterJson) as JsonMap;
  assert.equal(after.passed, 2);
  assert.equal(after.calls, 2);
});

test("verification refuses servers that are not hosted or are switched off", async () => {
  for (const row of [hostedRow({ kind: "remote" }), hostedRow({ enabled: false })]) {
    await signedIn();
    recordedDb.reset({
      Session: { first: () => sessionRow(["mcp:read", "mcp:manage"]) },
      McpServer: { first: () => row },
    });
    await assert.rejects(verifyHostedServer({ serverId: "srv1" }, { fetchFor: () => async () => Response.json({}) }), /VALIDATION/);
    assert.equal(recordedDb.called("McpServer", "updateAndCount").length, 0);
  }
});

test("tool details and the OpenAPI export read the stored hosted spec", async () => {
  await signedIn();
  recordedDb.reset({
    Session: { first: () => sessionRow(["mcp:read", "mcp:manage"]) },
    McpServer: { first: () => hostedRow() },
  });
  const details = await loadHostedTools({ serverId: "srv1" });
  assert.deepEqual(details.headers, { "X-Version": "2" });
  assert.deepEqual(
    details.tools.map((tool) => [tool.name, tool.required]),
    [
      ["list_pets", []],
      ["get_pet", ["petId"]],
      ["delete_pet", ["petId"]],
    ],
  );
  const json = await exportHostedOpenApi({ serverId: "srv1" }, "json");
  assert.equal(json.filename, "pet-store.openapi.json");
  const document = JSON.parse(json.text) as JsonMap;
  assert.equal(document.openapi, "3.1.0");
  assert.ok(!json.text.includes(TOKEN));
  const yaml = await exportHostedOpenApi({ serverId: "srv1" }, "yaml");
  assert.equal(yaml.filename, "pet-store.openapi.yaml");
  assert.match(yaml.text, /^openapi: 3\.1\.0$/m);
});

const PROXMOX_LOGIN = {
  method: "POST",
  path: "/access/ticket",
  encoding: "form",
  fields: { username: "{username}", password: "{password}" },
  tokens: { ticket: { from: "body", name: "/data/ticket" }, csrf: { from: "body", name: "/data/CSRFPreventionToken" } },
  apply: [
    { in: "cookie", name: "PVEAuthCookie", source: "ticket" },
    { in: "header", name: "CSRFPreventionToken", source: "csrf" },
  ],
};

test("connection settings replace headers and the login, keep the tools, and audit names only", async () => {
  await signedIn();
  recordedDb.reset({
    Session: { first: () => sessionRow(["mcp:read", "mcp:manage"]) },
    McpServer: { first: () => hostedRow({ authType: "basic", authHeader: "root@pam" }) },
  });
  await updateHostedConnection({ serverId: "srv1", headers: { "X-Tenant": "north" }, session: PROXMOX_LOGIN });
  const [update] = recordedDb.called("McpServer", "updateAndCount");
  const spec = (update!.data as { spec: JsonMap }).spec;
  assert.deepEqual(spec.headers, { "X-Tenant": "north" });
  assert.deepEqual((spec.session as JsonMap).path, "/access/ticket");
  assert.equal((spec.tools as JsonMap[]).length, 3);
  const [audit] = recordedDb.called("GatewayAuditLog", "create");
  const entry = audit!.data as { action: string; beforeJson: string; afterJson: string };
  assert.equal(entry.action, "mcp_server.connection");
  assert.deepEqual(JSON.parse(entry.beforeJson), { headers: ["X-Version"], session: null });
  assert.deepEqual(JSON.parse(entry.afterJson), {
    headers: ["X-Tenant"],
    session: { method: "POST", path: "/access/ticket", apply: ["cookie:PVEAuthCookie", "header:CSRFPreventionToken"] },
  });
  assert.ok(!entry.afterJson.includes("north"));
});

test("connection settings clear headers and refuse a login without user name and password authentication", async () => {
  await signedIn();
  recordedDb.reset({
    Session: { first: () => sessionRow(["mcp:read", "mcp:manage"]) },
    McpServer: { first: () => hostedRow() },
  });
  await updateHostedConnection({ serverId: "srv1", headers: {}, session: null });
  const [update] = recordedDb.called("McpServer", "updateAndCount");
  const spec = (update!.data as { spec: JsonMap }).spec;
  assert.equal(spec.headers, undefined);
  assert.equal(spec.session, undefined);
  await signedIn();
  recordedDb.reset({
    Session: { first: () => sessionRow(["mcp:read", "mcp:manage"]) },
    McpServer: { first: () => hostedRow() },
  });
  await assert.rejects(updateHostedConnection({ serverId: "srv1", headers: {}, session: PROXMOX_LOGIN }), /MCP_SESSION_NEEDS_BASIC/);
  assert.equal(recordedDb.called("McpServer", "updateAndCount").length, 0);
});
