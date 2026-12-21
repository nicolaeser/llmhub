import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, afterAll, beforeAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { seal } from "@/lib/crypto";
import { issueMcpAccessKey, selfMcpChain } from "@/lib/mcp/access-tokens";
import { toolSpecOf } from "@/lib/mcp/hosted";
import { mcpReadiness, serverReadiness } from "@/lib/mcp/readiness";
import { startAuthorization } from "@/lib/oauth/authorize";
import { registerClient } from "@/lib/oauth/clients";
import { approveConsent, loadConsent } from "@/lib/oauth/consent";
import { oauthIssuer } from "@/lib/oauth/issuer";
import { resourceOfScope } from "@/lib/oauth/resource";
import { tokenEndpoint } from "@/lib/oauth/token";
import { GET as discovery } from "@/app/api/v1/mcp/route";
import { POST as serverMcp } from "@/app/api/v1/mcp/[serverId]/route";
import { POST as pinnedMcp } from "@/app/api/v1/mcp/[serverId]/[instance]/route";
import type { JsonMap } from "@/types/gateway";
import type { HostedTool, McpEndpointList } from "@/types/mcp";
import { closeDatabase, uniqueName } from "./support/database";
import { sessionOf, TestData } from "./support/fixtures";

afterAll(closeDatabase);

const NODES: HostedTool = {
  name: "list_nodes",
  title: "List nodes",
  description: "Lists the cluster nodes.",
  action: "read",
  method: "GET",
  path: "/nodes",
  query: [],
  inputSchema: { type: "object", properties: { filter: { type: "string" } } },
};

const tokenOf = (label: string) => [label, "api", "7d2e"].join("-");

const hits: { path: string; auth: string }[] = [];
let origin = "";

const api = createServer((req: IncomingMessage, res: ServerResponse) => {
  const path = req.url ?? "";
  hits.push({ path, auth: req.headers.authorization ?? "" });
  const host = path.split("/")[1] ?? "";
  if (req.headers.authorization !== `Bearer ${tokenOf(host)}`) {
    res.writeHead(401).end();
    return;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ host, path }));
});

beforeAll(async () => {
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(() => {
  api.close();
});

function hostedServer(credentialMode: string) {
  return db.orm.public.McpServer.create({
    name: uniqueName("pve").slice(0, 40),
    description: "Proxmox VE",
    url: `${origin}/own`,
    kind: "hosted",
    internal: true,
    global: true,
    globalAccess: "read",
    template: credentialMode === "company",
    credentialMode,
    authType: "bearer",
    authSecret: seal(tokenOf("own")),
    spec: JSON.parse(JSON.stringify({ tools: [NODES] })),
    tools: JSON.parse(JSON.stringify([toolSpecOf(NODES)])),
    toolActions: { list_nodes: "read" },
    refreshedAt: new Date(),
  });
}

function instance(serverId: string, orgId: string | null, slug: string, name: string) {
  return db.orm.public.McpInstallation.create({
    serverId,
    orgId,
    slug,
    name,
    enabled: true,
    baseUrl: `${origin}/${slug}`,
    authType: "bearer",
    authSecret: seal(tokenOf(slug)),
  });
}

function rpc(secret: string, path: string, body: JsonMap): Request {
  return new Request(`http://hub.local${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify(body),
  });
}

const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };

function call(args: JsonMap): JsonMap {
  return { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_nodes", arguments: args } };
}

async function viaServer(secret: string, serverId: string, body: JsonMap) {
  const res = await serverMcp(rpc(secret, `/api/v1/mcp/${serverId}`, body), { params: Promise.resolve({ serverId }) });
  return { status: res.status, headers: res.headers, body: (await res.json()) as JsonMap };
}

async function viaPinned(secret: string, serverId: string, slug: string, body: JsonMap) {
  const res = await pinnedMcp(rpc(secret, `/api/v1/mcp/${serverId}/${slug}`, body), {
    params: Promise.resolve({ serverId, instance: slug }),
  });
  return { status: res.status, headers: res.headers, body: (await res.json()) as JsonMap };
}

function toolsOf(body: JsonMap): JsonMap[] {
  return ((body.result as JsonMap).tools as JsonMap[]) ?? [];
}

function instanceProperty(tool: JsonMap | undefined): JsonMap | undefined {
  return ((tool?.inputSchema as JsonMap | undefined)?.properties as Record<string, JsonMap> | undefined)?.instance;
}

function resultOf(body: JsonMap): { isError: boolean; text: string } {
  const result = body.result as { isError: boolean; content: { text: string }[] };
  return { isError: result.isError, text: result.content[0]?.text ?? "" };
}

async function tokenFor(userId: string, orgId: string, serverId: string): Promise<string> {
  const issued = await issueMcpAccessKey({
    kind: "mcp",
    name: "Instances token",
    orgId,
    memberId: null,
    projectId: null,
    userId,
    serverIds: [serverId],
    access: {},
    expiresAt: null,
    allowedIps: [],
    actor: userId,
  });
  return issued.secret ?? "";
}

test("each company sees its own instances as the instance argument and tool calls reach the chosen base URL", async () => {
  const data = new TestData();
  const server = await hostedServer("company");
  try {
    const orgA = await data.org();
    const orgB = await data.org();
    await instance(server.id, null, "pve-01", "pve-01 Frankfurt");
    await instance(server.id, null, "pve-02", "pve-02 Berlin");
    await instance(server.id, orgA.id, "acme", "Acme cluster");
    await instance(server.id, orgB.id, "globex", "Globex secret cluster");
    const userA = await data.user({ orgId: orgA.id });
    const userB = await data.user({ orgId: orgB.id });
    const [secretA, secretB] = await Promise.all([tokenFor(userA.id, orgA.id, server.id), tokenFor(userB.id, orgB.id, server.id)]);

    const listedA = await viaServer(secretA, server.id, LIST);
    assert.equal(listedA.status, 200);
    const [toolA] = toolsOf(listedA.body);
    assert.deepEqual(instanceProperty(toolA)?.enum, ["pve-01", "pve-02", "acme"]);
    assert.deepEqual((toolA!.inputSchema as JsonMap).required, ["instance"]);
    assert.match(String(instanceProperty(toolA)?.description), /acme — Acme cluster/);
    assert.equal(JSON.stringify(listedA.body).includes("globex"), false);
    const [toolB] = toolsOf((await viaServer(secretB, server.id, LIST)).body);
    assert.deepEqual(instanceProperty(toolB)?.enum, ["pve-01", "pve-02", "globex"]);

    hits.length = 0;
    const chosen = resultOf((await viaServer(secretA, server.id, call({ instance: "pve-02", filter: "online" }))).body);
    assert.equal(chosen.isError, false, chosen.text);
    assert.deepEqual(JSON.parse(chosen.text), { host: "pve-02", path: "/pve-02/nodes?filter=online" });
    assert.deepEqual(hits, [{ path: "/pve-02/nodes?filter=online", auth: `Bearer ${tokenOf("pve-02")}` }]);
    const own = resultOf((await viaServer(secretA, server.id, call({ instance: "acme" }))).body);
    assert.equal(JSON.parse(own.text).host, "acme");

    hits.length = 0;
    const missing = resultOf((await viaServer(secretA, server.id, call({}))).body);
    assert.equal(missing.isError, true);
    assert.match(
      missing.text,
      /"instance" argument is required\. Pass "instance" as one of: pve-01 — pve-01 Frankfurt; pve-02 — pve-02 Berlin; acme — Acme cluster\./,
    );
    const foreign = resultOf((await viaServer(secretA, server.id, call({ instance: "globex" }))).body);
    const unknown = resultOf((await viaServer(secretA, server.id, call({ instance: "nowhere" }))).body);
    assert.equal(foreign.isError, true);
    assert.equal(foreign.text.replace("globex", "X"), unknown.text.replace("nowhere", "X"));
    assert.equal(foreign.text.includes("Globex secret cluster"), false);
    assert.deepEqual(hits, []);

    const listed = (await (
      await discovery(new Request("http://hub.local/api/v1/mcp", { headers: { authorization: `Bearer ${secretA}` } }))
    ).json()) as McpEndpointList;
    const entry = listed.data.find((item) => item.id === server.id);
    assert.deepEqual(
      entry?.instances?.map((item) => [item.slug, item.scope, item.path]),
      [
        ["pve-01", "platform", `/api/v1/mcp/${server.id}/pve-01`],
        ["pve-02", "platform", `/api/v1/mcp/${server.id}/pve-02`],
        ["acme", "company", `/api/v1/mcp/${server.id}/acme`],
      ],
    );
    assert.equal(JSON.stringify(listed).includes("globex"), false);
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
  }
});

test("a pinned endpoint serves one instance without the argument and refuses other companies' slugs uniformly", async () => {
  const data = new TestData();
  const server = await hostedServer("company");
  try {
    const orgA = await data.org();
    const orgB = await data.org();
    await instance(server.id, null, "pve-01", "pve-01 Frankfurt");
    await instance(server.id, orgA.id, "acme", "Acme cluster");
    await instance(server.id, orgB.id, "globex", "Globex secret cluster");
    const userA = await data.user({ orgId: orgA.id });
    const secretA = await tokenFor(userA.id, orgA.id, server.id);

    const listed = await viaPinned(secretA, server.id, "acme", LIST);
    assert.equal(listed.status, 200);
    const [tool] = toolsOf(listed.body);
    assert.equal(instanceProperty(tool), undefined);
    assert.deepEqual(tool?.inputSchema, NODES.inputSchema);

    hits.length = 0;
    const result = resultOf((await viaPinned(secretA, server.id, "acme", call({ instance: "pve-01" }))).body);
    assert.equal(result.isError, false, result.text);
    assert.equal(JSON.parse(result.text).host, "acme");
    assert.deepEqual(hits, [{ path: "/acme/nodes", auth: `Bearer ${tokenOf("acme")}` }]);

    const foreign = await viaPinned(secretA, server.id, "globex", LIST);
    const unknown = await viaPinned(secretA, server.id, "nowhere", LIST);
    const defaulted = await viaPinned(secretA, server.id, "default", LIST);
    assert.deepEqual([foreign.status, unknown.status, defaulted.status], [404, 404, 404]);
    assert.deepEqual(foreign.body, unknown.body);
    assert.equal(JSON.stringify(foreign.body).includes("Globex"), false);
    assert.match(String((foreign.body.error as JsonMap).message), /^Unknown MCP server\./);

    const chain = await runAsPrincipal(sessionOf(userA, { permissions: ["mcp:connect"] }), () =>
      selfMcpChain(sessionOf(userA, { permissions: ["mcp:connect"] })),
    );
    const pinned = await serverReadiness(chain, server.id, "globex");
    assert.equal(pinned.state, "not_available");
    assert.equal(JSON.stringify(pinned).includes("Globex"), false);
    const [readiness] = await mcpReadiness(chain, [server.id]);
    assert.deepEqual(
      readiness?.instances?.map((item) => [item.slug, item.state]),
      [
        ["pve-01", "ready"],
        ["acme", "ready"],
      ],
    );
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
  }
});

test("exactly one usable connection keeps tools unchanged and shared servers count their own URL", async () => {
  const data = new TestData();
  const shared = await hostedServer("shared");
  const company = await hostedServer("company");
  try {
    const org = await data.org();
    const user = await data.user({ orgId: org.id });
    await instance(company.id, org.id, "acme", "Acme cluster");
    const secret = await tokenFor(user.id, org.id, company.id);
    const [single] = toolsOf((await viaServer(secret, company.id, LIST)).body);
    assert.deepEqual(single?.inputSchema, NODES.inputSchema);
    const result = resultOf((await viaServer(secret, company.id, call({}))).body);
    assert.equal(JSON.parse(result.text).host, "acme");

    const sharedSecret = await tokenFor(user.id, org.id, shared.id);
    const [own] = toolsOf((await viaServer(sharedSecret, shared.id, LIST)).body);
    assert.equal(instanceProperty(own), undefined);
    await instance(shared.id, null, "pve-01", "pve-01 Frankfurt");
    const [withPlatform] = toolsOf((await viaServer(sharedSecret, shared.id, LIST)).body);
    assert.deepEqual(instanceProperty(withPlatform)?.enum, ["default", "pve-01"]);
    hits.length = 0;
    const viaDefault = resultOf((await viaServer(sharedSecret, shared.id, call({ instance: "default" }))).body);
    assert.equal(JSON.parse(viaDefault.text).host, "own");
    assert.deepEqual(hits, [{ path: "/own/nodes", auth: `Bearer ${tokenOf("own")}` }]);
    const pinnedDefault = resultOf((await viaPinned(sharedSecret, shared.id, "default", call({}))).body);
    assert.equal(JSON.parse(pinnedDefault.text).host, "own");
  } finally {
    await db.orm.public.McpServer.where((row) => row.id.in([shared.id, company.id])).deleteAndCount();
    await data.cleanup();
  }
});

test("OAuth tokens for a pinned endpoint work only there and server-endpoint tokens never reach a pinned one", async () => {
  const data = new TestData();
  const server = await hostedServer("company");
  let clientId = "";
  try {
    const org = await data.org();
    const other = await data.org();
    await instance(server.id, null, "pve-01", "pve-01 Frankfurt");
    await instance(server.id, org.id, "acme", "Acme cluster");
    await instance(server.id, other.id, "globex", "Globex secret cluster");
    const user = await data.user({ orgId: org.id });
    const session = sessionOf(user, { permissions: ["mcp:connect"] });
    const redirect = "http://127.0.0.1/callback";
    clientId = (await registerClient({ client_name: "Pinned", redirect_uris: [redirect] }, uniqueName("ip"))).client_id;

    async function accessToken(instanceSlug?: string): Promise<string> {
      const verifier = randomBytes(32).toString("base64url");
      const resource = resourceOfScope(oauthIssuer(), {
        kind: "server",
        serverId: server.id,
        ...(instanceSlug ? { instance: instanceSlug } : {}),
      });
      const started = await startAuthorization(
        new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256",
          resource,
        }),
        uniqueName("ip"),
      );
      assert.equal(started.kind, "consent");
      const requestId = started.kind === "consent" ? started.requestId : "";
      const view = await runAsPrincipal(session, () => loadConsent(requestId));
      assert.deepEqual(view.endpoint, { kind: "server", serverId: server.id, ...(instanceSlug ? { instance: instanceSlug } : {}) });
      const approved = await runAsPrincipal(session, () =>
        approveConsent({ requestId, servers: [{ id: server.id, access: "read" }], lifetimeDays: 1 }),
      );
      const code = new URL(approved.redirect).searchParams.get("code") ?? "";
      const issued = await tokenEndpoint(
        new Request("http://hub.local/oauth/token", { method: "POST" }),
        new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, resource }),
        uniqueName("ip"),
      );
      return issued.access_token;
    }

    const pinnedToken = await accessToken("acme");
    assert.equal((await viaPinned(pinnedToken, server.id, "acme", LIST)).status, 200);
    const onServer = await viaServer(pinnedToken, server.id, LIST);
    assert.equal(onServer.status, 401);
    assert.match(onServer.headers.get("www-authenticate") ?? "", new RegExp(`oauth-protected-resource/api/v1/mcp/${server.id}"`));
    const onSibling = await viaPinned(pinnedToken, server.id, "pve-01", LIST);
    assert.equal(onSibling.status, 401);
    assert.match(onSibling.headers.get("www-authenticate") ?? "", new RegExp(`oauth-protected-resource/api/v1/mcp/${server.id}/pve-01"`));

    const serverToken = await accessToken();
    assert.equal((await viaServer(serverToken, server.id, LIST)).status, 200);
    assert.equal((await viaPinned(serverToken, server.id, "acme", LIST)).status, 401);

    const verifier = randomBytes(32).toString("base64url");
    const started = await startAuthorization(
      new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        resource: resourceOfScope(oauthIssuer(), { kind: "server", serverId: server.id, instance: "globex" }),
      }),
      uniqueName("ip"),
    );
    const requestId = started.kind === "consent" ? started.requestId : "";
    const view = await runAsPrincipal(session, () => loadConsent(requestId));
    assert.equal(view.access.readiness?.state, "not_available");
    assert.equal(JSON.stringify(view).includes("Globex"), false);
    await assert.rejects(
      runAsPrincipal(session, () => approveConsent({ requestId, servers: [{ id: server.id, access: "read" }], lifetimeDays: 1 })),
      (err: unknown) => err instanceof Error && err.message === "VALIDATION",
    );
  } finally {
    await db.orm.public.OAuthClient.where({ id: clientId }).deleteAndCount();
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
  }
});
