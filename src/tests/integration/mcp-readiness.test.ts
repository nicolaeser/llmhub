import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { seal } from "@/lib/crypto";
import { issueMcpAccessKey, selfMcpChain } from "@/lib/mcp/access-tokens";
import { saveMcpInstallation } from "@/lib/mcp/catalog";
import { diagnoseAccess } from "@/lib/mcp/diagnose";
import { mcpEndpointPath } from "@/lib/mcp/endpoint-paths";
import { mcpEndpointRoutes, serverScope } from "@/lib/mcp/endpoint-routes";
import { mcpReadiness } from "@/lib/mcp/readiness";
import { startAuthorization } from "@/lib/oauth/authorize";
import { registerClient } from "@/lib/oauth/clients";
import { approveConsent, loadConsent, loadConsentServers } from "@/lib/oauth/consent";
import { oauthIssuer } from "@/lib/oauth/issuer";
import { resourceOfScope } from "@/lib/oauth/resource";
import { closeDatabase, ownerSession, uniqueName } from "./support/database";
import { sessionOf, TestData } from "./support/fixtures";

afterAll(closeDatabase);

const TOOLS = ["search"].map((name) => ({ name, title: "", description: name, inputSchema: { type: "object" } }));

const failsWith = (code: string) => (err: unknown) => err instanceof Error && err.message === code;

function server(label: string, data: Record<string, unknown> = {}) {
  return db.orm.public.McpServer.create({
    name: uniqueName(label).slice(0, 40),
    description: `${label} description`,
    url: "http://127.0.0.1:1/mcp",
    internal: true,
    authType: "bearer",
    tools: TOOLS,
    toolActions: { search: "read" },
    refreshedAt: new Date(),
    ...data,
  });
}

async function missingMessage(serverId: string, secret: string): Promise<{ status: number; message: string }> {
  const routes = mcpEndpointRoutes(serverScope);
  const path = mcpEndpointPath({ kind: "server", serverId });
  const res = await routes.POST(
    new Request(`http://hub.local${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }),
    }),
    { params: Promise.resolve({ serverId }) },
  );
  const body = (await res.json()) as { error?: { message?: string } };
  return { status: res.status, message: body.error?.message ?? "" };
}

test("readiness, consent, and the endpoint 404 name a missing own sign-in only for granted servers", async () => {
  const data = new TestData();
  const org = await data.org();
  const otherOrg = await data.org();
  const [personal, foreign] = await Promise.all([
    server("ready-person", { credentialMode: "person" }),
    server("ready-foreign", { authSecret: seal("upstream-secret") }),
  ]);
  const clientIds: string[] = [];
  try {
    const user = await data.user({ orgId: org.id });
    const session = sessionOf(user, { permissions: ["mcp:connect"] });
    await db.orm.public.McpAssignment.createAndCount([
      { serverId: personal.id, orgId: org.id, access: "all" },
      { serverId: foreign.id, orgId: otherOrg.id, access: "all" },
    ]);

    const chain = await runAsPrincipal(session, () => selfMcpChain(session));
    const [mine, hidden, unknown] = await mcpReadiness(chain, [personal.id, foreign.id, "cmmissingserver000000000"]);
    assert.deepEqual(
      [mine?.state, mine?.nextAction, mine?.server?.name],
      ["needs_my_credential", { kind: "connect_personal", serverId: personal.id }, personal.name],
    );
    assert.deepEqual({ ...hidden, serverId: "" }, { ...unknown, serverId: "" });
    assert.equal(JSON.stringify(hidden).includes(foreign.name), false);

    const token = await issueMcpAccessKey({
      kind: "mcp",
      name: "Readiness token",
      orgId: org.id,
      memberId: null,
      projectId: null,
      userId: user.id,
      serverIds: [personal.id, foreign.id],
      access: {},
      expiresAt: null,
      allowedIps: [],
      actor: user.id,
    });
    const own = await missingMessage(personal.id, token.secret ?? "");
    assert.equal(own.status, 404);
    assert.match(own.message, new RegExp(`^${personal.name} needs your own sign-in`));
    const other = await missingMessage(foreign.id, token.secret ?? "");
    assert.equal(other.status, 404);
    assert.match(other.message, /^Unknown MCP server\./);
    assert.equal(other.message.includes(foreign.name), false);

    const client = await registerClient({ client_name: "Readiness", redirect_uris: ["http://127.0.0.1/cb"] }, uniqueName("ip"));
    clientIds.push(client.client_id);
    const verifier = randomBytes(32).toString("base64url");
    const started = await startAuthorization(
      new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        resource: resourceOfScope(oauthIssuer(), { kind: "server", serverId: personal.id }),
      }),
      uniqueName("ip"),
    );
    const requestId = started.kind === "consent" ? started.requestId : "";
    const view = await runAsPrincipal(session, () => loadConsent(requestId));
    assert.equal(view.access.server, null);
    assert.equal(view.access.readiness?.state, "needs_my_credential");
    assert.equal(view.access.readiness?.server?.name, personal.name);
    await assert.rejects(
      runAsPrincipal(session, () => approveConsent({ requestId, servers: [{ id: personal.id, access: "read" }], lifetimeDays: 1 })),
      failsWith("VALIDATION"),
    );

    await db.orm.public.McpUserCredential.create({
      serverId: personal.id,
      userId: user.id,
      authType: "bearer",
      authSecret: seal("personal-secret"),
    });
    const rechecked = await runAsPrincipal(session, () => loadConsentServers({ requestId }));
    assert.equal(rechecked.readiness?.state, "ready");
    assert.deepEqual(rechecked.server && [rechecked.server.id, rechecked.server.maxAccess, rechecked.server.toolsAt], [
      personal.id,
      "read",
      { read: 1, write: 1, all: 1 },
    ]);
  } finally {
    await db.orm.public.OAuthClient.where((row) => row.id.in(clientIds)).deleteAndCount();
    await db.orm.public.McpServer.where((row) => row.id.in([personal.id, foreign.id])).deleteAndCount();
    await data.cleanup();
  }
});

test("diagnosis explains a subject's access and stays inside the caller's company", async () => {
  const data = new TestData();
  const org = await data.org();
  const otherOrg = await data.org();
  const tracker = await server("diag-company", { credentialMode: "company", template: true });
  try {
    const subject = await data.user({ orgId: org.id });
    const outsider = await data.member(otherOrg.id);
    await db.orm.public.McpAssignment.createAndCount([{ serverId: tracker.id, orgId: org.id, access: "read" }]);
    const platform = await ownerSession();
    data.ownUser(platform.user.id);

    const missing = await runAsPrincipal(platform, () => diagnoseAccess({ serverId: tracker.id, subject: { kind: "user", id: subject.id } }));
    assert.deepEqual(
      missing.steps.map((step) => [step.check, step.ok]),
      [
        ["enabled", true],
        ["default", true],
        ["blocked", true],
        ["level", true],
        ["allowlist", true],
        ["credentials", false],
        ["company", false],
      ],
    );
    assert.equal(missing.ready, false);

    const companyAdmin = sessionOf(await data.user({ orgId: org.id }), { permissions: ["mcp:install", "mcp:read"] });
    await runAsPrincipal(companyAdmin, () =>
      saveMcpInstallation({
        serverId: tracker.id,
        orgId: org.id,
        enabled: true,
        authType: "bearer",
        secret: "company-secret",
        companyAccess: "all",
      }),
    );
    const rule = await db.orm.public.McpAssignment.where({ serverId: tracker.id, orgId: org.id }).select("access").first();
    assert.equal(rule?.access, "all");
    const audited = await db.orm.public.GatewayAuditLog.where({ objectId: tracker.id, action: "mcp_server.company_access" })
      .select("beforeJson", "afterJson")
      .first();
    assert.deepEqual(JSON.parse(audited?.beforeJson ?? "{}"), { orgId: org.id, access: "read" });
    assert.deepEqual(JSON.parse(audited?.afterJson ?? "{}"), { orgId: org.id, access: "all", extraTools: [], blockedTools: [] });

    const ready = await runAsPrincipal(companyAdmin, () => diagnoseAccess({ serverId: tracker.id, subject: { kind: "user", id: subject.id } }));
    assert.deepEqual([ready.ready, ready.level, ready.tools], [true, "all", ["search"]]);
    assert.equal(ready.chat?.offered, 1);
    assert.equal(ready.chat?.injected, 1);
    assert.deepEqual(ready.chat?.dropped, []);
    assert.equal(missing.chat, undefined);
    await assert.rejects(
      runAsPrincipal(companyAdmin, () => diagnoseAccess({ serverId: tracker.id, subject: { kind: "member", id: outsider.id } })),
      failsWith("NOT_FOUND"),
    );
    await assert.rejects(
      runAsPrincipal(companyAdmin, () =>
        saveMcpInstallation({ serverId: tracker.id, orgId: otherOrg.id, enabled: true, authType: "bearer", secret: "x", companyAccess: "all" }),
      ),
      failsWith("FORBIDDEN"),
    );

    await runAsPrincipal(companyAdmin, () =>
      saveMcpInstallation({ serverId: tracker.id, orgId: org.id, enabled: true, authType: "bearer", secret: "", companyAccess: "inherit" }),
    );
    assert.equal(await db.orm.public.McpAssignment.where({ serverId: tracker.id, orgId: org.id }).select("id").first(), null);
    await runAsPrincipal(companyAdmin, () =>
      saveMcpInstallation({ serverId: tracker.id, orgId: org.id, enabled: true, authType: "bearer", secret: "" }),
    );
    assert.equal(await db.orm.public.McpAssignment.where({ serverId: tracker.id, orgId: org.id }).select("id").first(), null);
  } finally {
    await db.orm.public.GatewayAuditLog.where({ objectId: tracker.id }).deleteAndCount();
    await db.orm.public.McpServer.where({ id: tracker.id }).deleteAndCount();
    await data.cleanup();
  }
});
