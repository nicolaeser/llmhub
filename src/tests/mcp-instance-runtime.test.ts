import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, afterAll, beforeAll } from "bun:test";
import { seal } from "@/lib/crypto";
import { mcpEndpointPath, mcpInstanceEndpointPath, mcpMessagesPath, mcpServerEndpointPath, sameMcpScope } from "@/lib/mcp/endpoint-paths";
import {
  instanceArgName,
  instanceBoundTools,
  instanceTool,
  MCP_INSTANCE_ARG,
  MCP_INSTANCE_ARG_FALLBACK,
  pickInstance,
  upstreamTool,
} from "@/lib/mcp/instance-arg";
import { instanceSlugFrom, instanceSlugValid } from "@/lib/mcp/instance-slug";
import type { JsonMap } from "@/types/gateway";
import type { HostedTool, McpBoundTool, McpChain, McpInstanceConnection, McpReadiness, McpServerRecord, McpToolSpec } from "@/types/mcp";

const CHOICES = [
  { slug: "default", name: "Proxmox" },
  { slug: "pve-01", name: "pve-01 Frankfurt" },
  { slug: "pve-02", name: "pve-02" },
];

const TOOL: McpToolSpec = {
  name: "list_vms",
  title: "List VMs",
  description: "Lists VMs.",
  inputSchema: { type: "object", properties: { node: { type: "string" } }, required: ["node"] },
};

const CHAIN: McpChain = { orgId: "org-a", teamId: "", projectId: "", memberId: "", keyId: "", userId: "user-1" };

function record(id: string, url: string, change: Partial<McpServerRecord> = {}): McpServerRecord {
  return {
    id,
    name: "Proxmox",
    url,
    authType: "none",
    authHeader: "",
    authSecret: "",
    internal: true,
    oauthGrant: "authorization_code",
    oauthClientId: "",
    oauthScopes: "",
    transport: "streamable_http",
    protocolVersion: "",
    kind: "hosted",
    spec: { tools: [] },
    media: { kind: "image", models: [] } as unknown as McpServerRecord["media"],
    knowledge: { storeIds: [] } as unknown as McpServerRecord["knowledge"],
    ...change,
  };
}

function connection(slug: string, url: string, change: Partial<McpInstanceConnection> = {}): McpInstanceConnection {
  return {
    id: slug === "default" ? null : `inst-${slug}`,
    slug,
    name: slug,
    scope: slug === "default" ? "default" : "platform",
    orgId: null,
    credential: slug === "default" ? "server" : "instance",
    record: record("srv", url, slug === "default" ? {} : { installationId: `inst-${slug}` }),
    ...change,
  };
}

test("the pinned endpoint path is the server path plus the encoded slug", () => {
  assert.equal(mcpServerEndpointPath("srv1"), "/api/v1/mcp/srv1");
  assert.equal(mcpInstanceEndpointPath("srv1", "pve-01"), "/api/v1/mcp/srv1/pve-01");
  assert.equal(mcpEndpointPath({ kind: "server", serverId: "srv1", instance: "pve-01" }), "/api/v1/mcp/srv1/pve-01");
  assert.equal(mcpEndpointPath({ kind: "server", serverId: "srv1" }), "/api/v1/mcp/srv1");
  assert.equal(mcpMessagesPath({ kind: "server", serverId: "srv1", instance: "pve-01" }), "/api/v1/mcp/srv1/pve-01/messages");
  assert.equal(sameMcpScope({ kind: "server", serverId: "srv1" }, { kind: "server", serverId: "srv1", instance: "pve-01" }), false);
  assert.equal(
    sameMcpScope({ kind: "server", serverId: "srv1", instance: "pve-01" }, { kind: "server", serverId: "srv1", instance: "pve-01" }),
    true,
  );
});

test("transport segment names are reserved and never become instance slugs", () => {
  for (const slug of ["sse", "messages", "default"]) assert.equal(instanceSlugValid(slug), false, slug);
  assert.equal(instanceSlugFrom("SSE"), "instance");
  assert.equal(instanceSlugFrom("Messages"), "instance");
});

test("more than one instance adds a required enum argument that names every choice", () => {
  const { tool, instanceArg } = instanceTool(TOOL, CHOICES);
  assert.equal(instanceArg, MCP_INSTANCE_ARG);
  const properties = tool.inputSchema.properties as Record<string, JsonMap>;
  assert.deepEqual(properties.instance?.enum, ["default", "pve-01", "pve-02"]);
  assert.equal(properties.instance?.type, "string");
  assert.match(String(properties.instance?.description), /default — Proxmox; pve-01 — pve-01 Frankfurt; pve-02\./);
  assert.deepEqual(tool.inputSchema.required, ["instance", "node"]);
  assert.deepEqual(properties.node, { type: "string" });
  assert.deepEqual(TOOL.inputSchema.required, ["node"]);
  assert.deepEqual(upstreamTool({ name: "list_vms", serverId: "srv", serverName: "Proxmox", tool, instanceArg }).inputSchema, {
    type: "object",
    properties: { node: { type: "string" } },
    required: ["node"],
  });
});

test("one instance leaves the tool untouched", () => {
  const single = instanceTool(TOOL, CHOICES.slice(0, 1));
  assert.equal(single.tool, TOOL);
  assert.equal(single.instanceArg, undefined);
  const bound: McpBoundTool[] = [
    { name: "a", serverId: "one", serverName: "One", tool: TOOL },
    { name: "b", serverId: "many", serverName: "Many", tool: TOOL },
  ];
  const [one, many] = instanceBoundTools(bound, (serverId) => (serverId === "many" ? CHOICES : CHOICES.slice(1, 2)));
  assert.equal(one?.instanceArg, undefined);
  assert.equal(one?.tool, TOOL);
  assert.equal(many?.instanceArg, "instance");
});

test("an upstream property called instance moves the injected argument to another name", () => {
  const schema = { type: "object", properties: { instance: { type: "string" } } };
  assert.equal(instanceArgName(schema), MCP_INSTANCE_ARG_FALLBACK);
  const { tool, instanceArg } = instanceTool({ ...TOOL, inputSchema: schema }, CHOICES);
  assert.equal(instanceArg, MCP_INSTANCE_ARG_FALLBACK);
  const properties = tool.inputSchema.properties as Record<string, JsonMap>;
  assert.deepEqual(properties.instance, { type: "string" });
  assert.deepEqual(properties.mcp_instance?.enum, ["default", "pve-01", "pve-02"]);
  const picked = pickInstance(CHOICES, { instance: "vm-7", mcp_instance: "pve-02" }, instanceArg);
  assert.deepEqual(picked, { ok: true, instance: CHOICES[2], args: { instance: "vm-7" } });
});

test("the instance argument is stripped before forwarding and wrong values name the choices", () => {
  assert.deepEqual(pickInstance(CHOICES, { instance: "pve-01", node: "n1" }, "instance"), {
    ok: true,
    instance: CHOICES[1],
    args: { node: "n1" },
  });
  const missing = pickInstance(CHOICES, { node: "n1" }, "instance");
  assert.equal(missing.ok, false);
  assert.match(!missing.ok ? missing.message : "", /"instance" argument is required.*default — Proxmox; pve-01 — pve-01 Frankfurt; pve-02/);
  const unknown = pickInstance(CHOICES, { instance: "acme-secret" }, "instance");
  assert.match(!unknown.ok ? unknown.message : "", /^Unknown instance "acme-secret"\. Pass "instance" as one of: default/);
  assert.equal(pickInstance(CHOICES, { instance: 7 }, "instance").ok, false);
  assert.deepEqual(pickInstance(CHOICES.slice(0, 1), { node: "n1" }, undefined), { ok: true, instance: CHOICES[0], args: { node: "n1" } });
  assert.match(String((pickInstance(CHOICES, {}, undefined) as { message: string }).message), /Reload the tool list/);
});

test("the executor targets the chosen instance and keys sessions by server and instance", async () => {
  const { executorTarget } = await import("@/lib/mcp/toolset");
  const connections = new Map([
    ["srv", [connection("default", "https://pve.example.com/api"), connection("pve-01", "https://pve-01.example.com/api")]],
  ]);
  const records = new Map([["srv", connections.get("srv")![0]!.record]]);
  const bound: McpBoundTool = { name: "list_vms", serverId: "srv", serverName: "Proxmox", ...instanceTool(TOOL, connections.get("srv")!) };
  const target = executorTarget(bound, { instance: "pve-01", node: "n1" }, records, connections);
  assert.equal(target.ok && target.record.url, "https://pve-01.example.com/api");
  assert.deepEqual(target.ok && target.args, { node: "n1" });
  assert.equal(target.ok && target.key, "srv\u0000pve-01");
  const own = executorTarget(bound, { instance: "default" }, records, connections);
  assert.equal(own.ok && own.key, "srv\u0000default");
  assert.equal(executorTarget(bound, {}, records, connections).ok, false);
  const legacy = executorTarget({ ...bound, tool: TOOL, instanceArg: undefined }, { node: "n1" }, records, new Map());
  assert.deepEqual(legacy.ok && [legacy.key, legacy.args], ["srv", { node: "n1" }]);
  assert.equal(executorTarget(bound, { instance: "pve-01" }, records, new Map()).ok, false);
});

test("a pinned scope narrows the endpoint to that one instance and unknown slugs to none", async () => {
  const { endpointConnections } = await import("@/lib/mcp/hub");
  const all = [connection("default", "https://pve.example.com/api"), connection("pve-01", "https://pve-01.example.com/api")];
  assert.equal(endpointConnections(all, { kind: "server", serverId: "srv" }).length, 2);
  assert.deepEqual(
    endpointConnections(all, { kind: "server", serverId: "srv", instance: "pve-01" }).map((item) => item.slug),
    ["pve-01"],
  );
  assert.deepEqual(endpointConnections(all, { kind: "server", serverId: "srv", instance: "acme" }), []);
  assert.deepEqual(endpointConnections(undefined, { kind: "server", serverId: "srv" }), []);
});

function candidateRow(change: Record<string, unknown> = {}) {
  return {
    id: "srv",
    name: "Proxmox",
    kind: "remote",
    credentialMode: "shared",
    credentialFallback: "none",
    lastError: "",
    refreshedAt: null,
    installations: [
      { id: "i2", orgId: null, name: "pve-02", slug: "pve-02", lastError: "MCP_TIMEOUT", checkedAt: new Date("2026-12-09T10:00:00Z") },
      { id: "i1", orgId: null, name: "pve-01 Frankfurt", slug: "pve-01", lastError: "", checkedAt: null },
      { id: "i3", orgId: "org-a", name: "Acme", slug: "acme", lastError: "", checkedAt: null },
      { id: "i4", orgId: "org-b", name: "Other", slug: "other", lastError: "", checkedAt: null },
    ],
    ...change,
  };
}

test("instance readiness lists the caller's candidates with their state and last error", async () => {
  const { instanceReadinessOf } = await import("@/lib/mcp/readiness");
  const usable = [connection("default", "https://pve.example.com/api"), connection("pve-01", "https://pve-01.example.com/api")];
  const shared = instanceReadinessOf(candidateRow(), CHAIN, usable, new Set());
  assert.deepEqual(
    shared.map((item) => [item.slug, item.scope, item.state, item.lastError]),
    [
      ["default", "default", "ready", ""],
      ["pve-01", "platform", "ready", ""],
      ["pve-02", "platform", "needs_shared_signin", "MCP_TIMEOUT"],
    ],
  );
  const company = instanceReadinessOf(candidateRow({ credentialMode: "company" }), CHAIN, [], new Set());
  assert.deepEqual(
    company.map((item) => [item.slug, item.state]),
    [
      ["pve-01", "needs_shared_signin"],
      ["pve-02", "needs_shared_signin"],
      ["acme", "needs_company_credential"],
    ],
  );
  const person = instanceReadinessOf(candidateRow({ credentialMode: "person" }), CHAIN, [], new Set());
  assert.deepEqual(
    person.map((item) => [item.slug, item.state]),
    [
      ["default", "needs_my_credential"],
      ["pve-01", "needs_my_credential"],
      ["pve-02", "needs_my_credential"],
    ],
  );
  const personCompany = instanceReadinessOf(candidateRow({ credentialMode: "person", credentialFallback: "company" }), CHAIN, [], new Set());
  assert.equal(
    personCompany.some((item) => item.scope === "default"),
    false,
  );
  const { instanceCandidates } = await import("@/lib/mcp/readiness");
  const withoutInstances = candidateRow({ credentialMode: "person", credentialFallback: "company", installations: [] });
  assert.deepEqual(instanceCandidates(withoutInstances, CHAIN), []);
  const scoped = instanceReadinessOf(candidateRow(), CHAIN, usable, new Set(["i:inst-pve-01"]));
  assert.equal(scoped.find((item) => item.slug === "pve-01")?.state, "needs_scope");
});

test("a pinned readiness reports only that instance and refuses foreign slugs uniformly", async () => {
  const { instanceReadinessOf, pinnedReadiness, unavailableReadiness } = await import("@/lib/mcp/readiness");
  const instances = instanceReadinessOf(
    candidateRow({ credentialMode: "company" }),
    CHAIN,
    [connection("pve-01", "https://pve-01.example.com/api")],
    new Set(),
  );
  const base: McpReadiness = {
    serverId: "srv",
    state: "ready",
    nextAction: { kind: "none" },
    server: { name: "Proxmox", description: "", kind: "remote", credentialMode: "company", signIn: "static" },
    grant: { maxAccess: "read", usefulFrom: "read", toolCount: 1, toolsAt: { read: 1, write: 1, all: 1 } },
    instances,
  };
  const ready = pinnedReadiness(base, "pve-01", CHAIN);
  assert.deepEqual([ready.state, ready.instances?.map((item) => item.slug)], ["ready", ["pve-01"]]);
  const acme = pinnedReadiness(base, "acme", CHAIN);
  assert.deepEqual([acme.state, acme.nextAction, acme.grant], ["needs_company_credential", { kind: "ask_company_admin" }, null]);
  assert.deepEqual(pinnedReadiness(base, "other", CHAIN), unavailableReadiness("srv"));
  assert.deepEqual(pinnedReadiness(base, "nope", CHAIN), unavailableReadiness("srv"));
});

const hits: { url: string; auth: string }[] = [];
let origin = "";

const api = createServer((req: IncomingMessage, res: ServerResponse) => {
  hits.push({ url: req.url ?? "", auth: req.headers.authorization ?? "" });
  if (req.url?.startsWith("/denied")) {
    res.writeHead(401).end();
    return;
  }
  if (req.url === "/api/nodes" && req.headers.authorization !== "Bearer pve-token") {
    res.writeHead(403).end();
    return;
  }
  if (req.url === "/api" || req.url === "/api/nodes" || req.url === "/flaky") {
    res.writeHead(req.url === "/flaky" ? 503 : 200, { "content-type": "application/json" }).end("{}");
    return;
  }
  res.writeHead(404).end();
});

beforeAll(async () => {
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(() => {
  api.close();
});

const NODES: HostedTool = {
  name: "list_nodes",
  title: "",
  description: "",
  action: "read",
  method: "GET",
  path: "/nodes",
  query: [],
  inputSchema: { type: "object", properties: {} },
};

test("the safe probe operation is a read GET without path parameters or required arguments", async () => {
  const { safeProbeTool } = await import("@/lib/mcp/hosted-probe");
  const write: HostedTool = { ...NODES, name: "reboot", action: "write", method: "POST" };
  const withParam: HostedTool = { ...NODES, name: "node", path: "/nodes/{node}" };
  const required: HostedTool = {
    ...NODES,
    name: "search",
    inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
  };
  assert.equal(safeProbeTool([write, withParam, required]), null);
  assert.equal(safeProbeTool([write, withParam, required, NODES])?.name, "list_nodes");
});

test("hosted instances are probed at their own base URL with their own credential", async () => {
  const { probeHosted } = await import("@/lib/mcp/hosted-probe");
  const token = ["pve", "token"].join("-");
  const instance = record("srv", `${origin}/api`, { authType: "bearer", authSecret: seal(token), spec: { tools: [NODES] } });
  hits.length = 0;
  const ok = await probeHosted(instance);
  assert.deepEqual([ok.connected, ok.error], [true, ""]);
  assert.deepEqual(
    hits.map((hit) => [hit.url, hit.auth]),
    [
      ["/api", `Bearer ${token}`],
      ["/api/nodes", `Bearer ${token}`],
    ],
  );
  const wrong = await probeHosted({ ...instance, authSecret: seal("other-secret") });
  assert.equal(wrong.error, "MCP_AUTH_FAILED");
  assert.equal((await probeHosted(record("srv", `${origin}/denied`))).error, "MCP_AUTH_FAILED");
  assert.equal((await probeHosted(record("srv", `${origin}/missing`))).error, "");
  assert.equal((await probeHosted(record("srv", `${origin}/flaky`))).error, "MCP_HTTP_ERROR");
  assert.equal((await probeHosted(record("srv", `${origin}/api`, { internal: false }))).error, "MCP_URL_INSECURE");
  assert.equal((await probeHosted(record("srv", "https://169.254.169.254/latest"))).error, "MCP_URL_BLOCKED");
  assert.equal((await probeHosted(record("srv", "http://unresolvable-host.invalid/api"))).error, "MCP_DNS_FAILED");
});

test("an instance connects with its own remembered connection and never with the server's when its address differs", async () => {
  const { instanceTarget, rememberRecordConnection } = await import("@/lib/mcp/toolset");
  const { forgetInstanceConnections, MAX_REMEMBERED_INSTANCES, rememberedInstanceConnection, rememberInstanceConnection } =
    await import("@/lib/mcp/instance-connections");
  forgetInstanceConnections();
  const base = record("srv", "https://pve.example.com/api", { kind: "remote", transport: "sse", protocolVersion: "2024-11-05" });
  const same = instanceTarget(base, "inst-1", base.url);
  assert.deepEqual([same.instanceId, same.transport, same.protocolVersion], ["inst-1", "sse", "2024-11-05"]);
  const other = instanceTarget(base, "inst-2", "https://pve-02.example.com/api");
  assert.deepEqual([other.url, other.transport, other.protocolVersion], ["https://pve-02.example.com/api", "streamable_http", ""]);

  await rememberRecordConnection(other, { transport: "streamable_http", protocolVersion: "2025-06-18" });
  assert.deepEqual(instanceTarget(base, "inst-2", "https://pve-02.example.com/api").protocolVersion, "2025-06-18");
  assert.equal(rememberedInstanceConnection("inst-2", "https://pve-03.example.com/api"), null);
  assert.equal(base.protocolVersion, "2024-11-05");

  rememberInstanceConnection("inst-3", "https://a.example.com", { transport: "streamable_http", protocolVersion: "" });
  assert.equal(rememberedInstanceConnection("inst-3", "https://a.example.com"), null);
  for (let index = 0; index <= MAX_REMEMBERED_INSTANCES; index += 1) {
    rememberInstanceConnection(`bulk-${index}`, "https://a.example.com", { transport: "streamable_http", protocolVersion: "2025-06-18" });
  }
  assert.equal(rememberedInstanceConnection("inst-2", "https://pve-02.example.com/api"), null);
  assert.ok(rememberedInstanceConnection(`bulk-${MAX_REMEMBERED_INSTANCES}`, "https://a.example.com"));
  forgetInstanceConnections();
});

test("installation and personal instance records carry the instance id so their sessions stay off the server row", async () => {
  const { applyInstallation, visibleInstances } = await import("@/lib/mcp/toolset");
  const base = record("srv", "https://pve.example.com/api", { kind: "remote", authType: "bearer", protocolVersion: "2026-07-28" });
  const row = {
    ...base,
    kind: "remote",
    credentialMode: "shared",
    credentialFallback: "none",
    oauthLogin: null,
    authSecret: seal("server-token"),
    installations: [
      {
        id: "inst-a",
        orgId: null,
        name: "A",
        slug: "a",
        enabled: true,
        baseUrl: "https://a.example.com/api",
        authType: "bearer",
        authHeader: "",
        authSecret: seal("a-token"),
        oauthLogin: null,
      },
    ],
    userCredentials: [],
  };
  const installed = applyInstallation(row, base, row.installations[0]!);
  assert.deepEqual(
    [installed?.instanceId, installed?.installationId, installed?.url, installed?.protocolVersion],
    ["inst-a", "inst-a", "https://a.example.com/api", ""],
  );
  const connections = visibleInstances(row, { orgId: "" });
  assert.deepEqual(
    connections.map((entry) => [entry.slug, entry.record.instanceId ?? null]),
    [
      ["default", null],
      ["a", "inst-a"],
    ],
  );
});
