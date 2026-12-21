import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { AuthError } from "@/lib/auth/errors";
import { gateRequest } from "@/lib/gateway/access/gate";
import { authenticateBearer, consolePrincipal, keyPrincipal } from "@/lib/gateway/access/principal";
import { GateError } from "@/lib/gateway/errors";
import { createKey, loadKeysPage, updateKey } from "@/lib/keys/manage";
import { MCP_TOKEN_PREFIX } from "@/lib/keys/kind";
import {
  createMcpToken,
  issueMcpAccessKey,
  loadMcpTokenKnowledgeBases,
  loadMcpTokenServers,
  loadMcpTokensPage,
  revokeMcpAccessKey,
  revokeMcpToken,
  rotateMcpToken,
} from "@/lib/mcp/access-tokens";
import { scopedMcpTools } from "@/lib/mcp/hub";
import { loadKeyMcpAccess, saveKeyMcpAccess } from "@/lib/mcp/key-access";
import { loadMcpServerList, loadMcpTargets, saveMcpAssignments } from "@/lib/mcp/servers";
import { chainOf } from "@/lib/mcp/resolve";
import { loadMcpServers } from "@/lib/mcp/toolset";
import type { Permission } from "@/types/auth";
import type { Principal } from "@/types/gateway";
import { closeDatabase, uniqueName } from "./support/database";
import { sessionOf, TestData } from "./support/fixtures";

afterAll(closeDatabase);

const forbidden = (err: unknown) => err instanceof AuthError && err.code === "FORBIDDEN";
const failsWith = (code: string) => (err: unknown) => err instanceof Error && err.message === code;

const TOOLS = ["search", "save", "purge"].map((name) => ({ name, title: "", description: name, inputSchema: { type: "object" } }));

const MANAGER: Permission[] = ["keys:read", "keys:manage", "tenancy:read", "tenancy:manage", "mcp:install", "mcp:connect"];

function serverRow(label: string) {
  return db.orm.public.McpServer.create({
    name: uniqueName(label).slice(0, 40),
    url: "http://127.0.0.1:1/mcp",
    internal: true,
    tools: TOOLS,
    toolActions: { search: "read", save: "write", purge: "delete" },
    refreshedAt: new Date(),
  });
}

async function reach(principal: Principal): Promise<Record<string, string[]>> {
  const { servers } = await loadMcpServers(chainOf(principal));
  return Object.fromEntries(servers.map((server) => [server.serverId, server.tools.map((tool) => tool.name)]));
}

async function keyCount(id: string): Promise<number> {
  return (await db.orm.public.VirtualKey.where({ id }).aggregate((aggregate) => ({ rows: aggregate.count() }))).rows;
}

function gate(path: string, secret: string) {
  return gateRequest(new Request(`http://hub.local${path}`, { method: "POST", headers: { authorization: `Bearer ${secret}` } }));
}

test("an MCP access token reaches only its servers, never more than its owner, and only on MCP endpoints", async () => {
  const data = new TestData();
  const servers = await Promise.all(["read", "full", "closed"].map(serverRow));
  const [readable, full, closed] = servers as [(typeof servers)[0], (typeof servers)[0], (typeof servers)[0]];
  try {
    const org = await data.org();
    const team = await data.team(org.id);
    const member = await data.member(org.id, team.id);
    const user = await data.user({ orgId: org.id });
    const admin = sessionOf(user, { permissions: MANAGER });
    const reader = sessionOf(await data.user({ orgId: org.id }), { permissions: ["keys:read"] });
    await db.orm.public.McpAssignment.createAndCount([
      { serverId: readable.id, orgId: org.id, access: "read" },
      { serverId: full.id, memberId: member.id, access: "all" },
    ]);

    const offered = await runAsPrincipal(admin, () => loadMcpTokenServers({ kind: "member", id: member.id }));
    assert.deepEqual(Object.fromEntries(offered.map((server) => [server.serverId, [server.level, server.toolCount]])), {
      [readable.id]: ["read", 1],
      [full.id]: ["all", 3],
    });
    await assert.rejects(
      runAsPrincipal(reader, () => loadMcpTokenServers({ kind: "self" })),
      forbidden,
    );

    const create = (servers: { serverId: string; access: string }[], extra: Record<string, unknown> = {}) =>
      runAsPrincipal(admin, () => createMcpToken({ name: uniqueName("token"), target: { kind: "member", id: member.id }, servers, ...extra }));
    await assert.rejects(create([{ serverId: closed.id, access: "inherit" }]), forbidden);
    await assert.rejects(create([{ serverId: readable.id, access: "all" }]), forbidden);
    await assert.rejects(create([]), failsWith("VALIDATION"));
    await assert.rejects(create([{ serverId: readable.id, access: "read" }], { allowedIps: ["not-an-ip"] }), failsWith("VALIDATION"));

    const issued = await create([
      { serverId: readable.id, access: "inherit" },
      { serverId: full.id, access: "write" },
    ]);
    assert.ok(issued.secret.startsWith(MCP_TOKEN_PREFIX));
    assert.equal(issued.token.kind, "mcp");
    assert.deepEqual(issued.token.owner, { kind: "member", label: member.name });
    assert.deepEqual(
      issued.token.servers.map((server) => [server.serverId, server.access]),
      [
        [readable.id, "inherit"],
        [full.id, "write"],
      ],
    );

    const principal = await authenticateBearer(issued.secret);
    assert.equal(principal.key?.kind, "mcp");
    assert.deepEqual(await reach(principal), { [readable.id]: ["search"], [full.id]: ["search", "save"] });

    await assert.rejects(
      gate("/api/v1/chat/completions", issued.secret),
      (err: unknown) => err instanceof GateError && err.code === "endpoint_not_allowed",
    );
    await assert.rejects(gate("/api/v1/models", issued.secret), GateError);
    await assert.rejects(gate("/api/subscription/v1/messages", issued.secret), GateError);
    const admitted = await gate(`/api/v1/mcp/${full.id}`, issued.secret);
    assert.equal(admitted.key?.token_id, issued.token.id);

    await db.orm.public.McpAssignment.where({ serverId: full.id, memberId: member.id }).deleteAndCount();
    assert.deepEqual(await reach(await authenticateBearer(issued.secret)), { [readable.id]: ["search"] });

    const listed = await runAsPrincipal(admin, () => loadMcpTokensPage());
    assert.deepEqual(
      listed.tokens.map((token) => token.id),
      [issued.token.id],
    );
    assert.equal(listed.canManage, true);
    const keys = await runAsPrincipal(admin, () => loadKeysPage());
    assert.equal(
      keys.keys.some((key) => key.token_id === issued.token.id),
      false,
    );
    await assert.rejects(
      runAsPrincipal(admin, () => updateKey({ id: issued.token.id, alias: "renamed", blocked: false })),
      failsWith("NOT_FOUND"),
    );

    const rotated = await runAsPrincipal(admin, () => rotateMcpToken(issued.token.id));
    assert.ok(rotated.secret.startsWith(MCP_TOKEN_PREFIX));
    assert.notEqual(rotated.secret, issued.secret);
    assert.equal((await authenticateBearer(rotated.secret)).key?.token_id, issued.token.id);

    await assert.rejects(
      runAsPrincipal(reader, () => revokeMcpToken(issued.token.id)),
      forbidden,
    );
    await runAsPrincipal(admin, () => revokeMcpToken(issued.token.id));
    await assert.rejects(authenticateBearer(rotated.secret), GateError);
    const audit = await db.orm.public.GatewayAuditLog.select("action")
      .where({ objectId: issued.token.id })
      .orderBy((row) => row.createdAt.asc())
      .all();
    assert.deepEqual(
      audit.map((row) => row.action),
      ["key.create", "key.rotate", "key.revoke"],
    );
  } finally {
    await db.orm.public.McpServer.where((row) => row.id.in(servers.map((server) => server.id))).deleteAndCount();
    await data.cleanup();
  }
});

test("OAuth backing keys have no usable secret and revoke through the token module only", async () => {
  const data = new TestData();
  const server = await serverRow("oauth");
  try {
    const org = await data.org();
    const user = await data.user({ orgId: org.id });
    await db.orm.public.McpAssignment.create({ serverId: server.id, orgId: org.id, access: "all" });
    const issued = await issueMcpAccessKey({
      kind: "oauth",
      name: "Connected app",
      orgId: org.id,
      userId: user.id,
      serverIds: [server.id],
      access: { [server.id]: "read" },
      actor: user.id,
    });
    assert.equal(issued.secret, undefined);
    assert.ok(issued.prefix.startsWith("oauth-"));
    const stored = await db.orm.public.VirtualKey.where({ id: issued.keyId }).firstOrThrow();
    assert.equal(stored.kind, "oauth");
    assert.deepEqual(stored.mcpServerIds, [server.id]);
    assert.deepEqual(stored.allowedEndpoints, []);

    const apiKey = await data.key({ orgId: org.id, userId: user.id });
    assert.equal(await revokeMcpAccessKey(apiKey.id, user.id), false);
    assert.equal(await revokeMcpAccessKey(issued.keyId, user.id), true);
    assert.equal(await keyCount(issued.keyId), 0);
    assert.equal(
      (await db.orm.public.McpAssignment.where({ keyId: issued.keyId }).aggregate((aggregate) => ({ rows: aggregate.count() }))).rows,
      0,
    );
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
  }
});

test("an API key's server whitelist narrows MCP tools and needs MCP rule rights to change", async () => {
  const data = new TestData();
  const servers = await Promise.all(["one", "two"].map(serverRow));
  const [one, two] = servers as [(typeof servers)[0], (typeof servers)[0]];
  try {
    const org = await data.org();
    const user = await data.user({ orgId: org.id });
    const admin = sessionOf(user, { permissions: MANAGER });
    const keyOnly = sessionOf(user, { permissions: ["keys:read", "keys:manage"] });
    await db.orm.public.McpAssignment.createAndCount(servers.map((server) => ({ serverId: server.id, orgId: org.id, access: "read" })));
    const { key } = await runAsPrincipal(admin, () => createKey({ alias: uniqueName("key"), mcpServerIds: [one.id] }));
    assert.equal(key.kind, "api");
    assert.deepEqual(key.mcp_server_ids, [one.id]);
    const secret = key.key ?? "";
    assert.deepEqual(Object.keys(await reach(await authenticateBearer(secret))), [one.id]);
    await gate("/api/v1/chat/completions", secret).catch((err: unknown) => {
      assert.ok(!(err instanceof GateError && err.code === "endpoint_not_allowed"));
    });

    await assert.rejects(
      runAsPrincipal(keyOnly, () => updateKey({ id: key.token_id, alias: key.key_alias, blocked: false, mcpServerIds: [] })),
      forbidden,
    );
    await assert.rejects(
      runAsPrincipal(admin, () => saveKeyMcpAccess({ keyId: key.token_id, serverIds: ["missing"], servers: [] })),
      failsWith("NOT_FOUND"),
    );
    const saved = await runAsPrincipal(admin, () => saveKeyMcpAccess({ keyId: key.token_id, serverIds: [two.id], servers: [] }));
    assert.deepEqual(saved.serverIds, [two.id]);
    assert.deepEqual(Object.keys(await reach(await authenticateBearer(secret))), [two.id]);
    const cleared = await runAsPrincipal(admin, () => saveKeyMcpAccess({ keyId: key.token_id, serverIds: [], servers: [] }));
    assert.deepEqual(cleared.serverIds, []);
    assert.deepEqual(Object.keys(await reach(await authenticateBearer(secret))).sort(), [one.id, two.id].sort());
  } finally {
    await db.orm.public.McpServer.where((row) => row.id.in(servers.map((server) => server.id))).deleteAndCount();
    await data.cleanup();
  }
});

function storeRow(data: { orgId: string; userId?: string; name: string }) {
  return db.orm.public.VectorStore.create({ id: `vs_${uniqueName("kb").replace(/-/g, "")}`, embeddingModel: "text-embedding-3-small", ...data });
}

test("an MCP access token reaches only the knowledge bases picked for it and no MCP server", async () => {
  const data = new TestData();
  const server = await serverRow("kb-token");
  try {
    const org = await data.org();
    const foreignOrg = await data.org();
    const user = await data.user({ orgId: org.id });
    const colleague = await data.user({ orgId: org.id });
    const admin = sessionOf(user, { permissions: MANAGER });
    await db.orm.public.McpAssignment.create({ serverId: server.id, orgId: org.id, access: "all" });
    const company = await storeRow({ orgId: org.id, name: "Company handbook" });
    const own = await storeRow({ orgId: org.id, userId: user.id, name: "My notes" });
    const theirs = await storeRow({ orgId: org.id, userId: colleague.id, name: "Their notes" });
    const foreign = await storeRow({ orgId: foreignOrg.id, name: "Foreign" });

    const offered = await runAsPrincipal(admin, () => loadMcpTokenKnowledgeBases({ kind: "self" }));
    assert.deepEqual(offered.map((base) => base.id).sort(), [company.id, own.id].sort());

    const create = (knowledgeStoreIds: string[]) =>
      runAsPrincipal(admin, () => createMcpToken({ name: uniqueName("token"), target: { kind: "self" }, servers: [], knowledgeStoreIds }));
    await assert.rejects(create([theirs.id]), forbidden);
    await assert.rejects(create([foreign.id]), forbidden);
    await assert.rejects(create([]), failsWith("VALIDATION"));

    const issued = await create([company.id]);
    assert.deepEqual(issued.token.servers, []);
    assert.deepEqual(issued.token.knowledgeBases, [{ id: company.id, name: "Company handbook" }]);
    const stored = await db.orm.public.VirtualKey.where({ id: issued.token.id }).firstOrThrow();
    assert.deepEqual(stored.knowledgeStoreIds, [company.id]);

    const principal = await authenticateBearer(issued.secret);
    assert.deepEqual(await reach(principal), {});
    assert.ok(await scopedMcpTools(principal, { kind: "kb", storeId: company.id }));
    assert.equal(await scopedMcpTools(principal, { kind: "kb", storeId: own.id }), null);
    assert.equal(await scopedMcpTools(principal, { kind: "kb", storeId: foreign.id }), null);
    const all = await scopedMcpTools(principal, { kind: "kb" });
    assert.match((await all?.instructions?.()) ?? "", new RegExp(`id ${company.id}`));
    assert.doesNotMatch((await all?.instructions?.()) ?? "", new RegExp(own.id));

    assert.equal((await gate(`/api/v1/mcpkb/${company.id}`, issued.secret)).key?.token_id, issued.token.id);
    assert.equal((await gate("/api/v1/mcpsys", issued.secret)).key?.token_id, issued.token.id);
    await assert.rejects(
      gate("/api/v1/vector_stores", issued.secret),
      (err: unknown) => err instanceof GateError && err.code === "endpoint_not_allowed",
    );

    const apiKey = await data.key({ orgId: org.id, userId: user.id });
    const keyPrincipalOf = await db.orm.public.VirtualKey.where({ id: apiKey.id }).firstOrThrow();
    assert.deepEqual(keyPrincipalOf.knowledgeStoreIds, []);
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
  }
});

test("mcp:connect lets a console user issue MCP access only for themselves, within their own access", async () => {
  const data = new TestData();
  const servers = await Promise.all(["connect-read", "connect-full"].map(serverRow));
  const [readable, full] = servers as [(typeof servers)[0], (typeof servers)[0]];
  try {
    const org = await data.org();
    const team = await data.team(org.id);
    const member = await data.member(org.id, team.id);
    const connector = sessionOf(await data.user({ orgId: org.id }), { permissions: ["mcp:connect", "tenancy:manage"] });
    const stranger = sessionOf(await data.user({ orgId: org.id }), { permissions: ["keys:read"] });
    const admin = sessionOf(await data.user({ orgId: org.id }), { permissions: MANAGER });
    await db.orm.public.McpAssignment.createAndCount([
      { serverId: readable.id, orgId: org.id, access: "read" },
      { serverId: full.id, memberId: member.id, access: "all" },
    ]);

    const page = await runAsPrincipal(connector, () => loadMcpTokensPage());
    assert.deepEqual(
      page.targets.map((option) => option.target),
      [{ kind: "self" }],
    );
    assert.deepEqual([page.canManage, page.canManageOthers], [true, false]);
    const offered = await runAsPrincipal(connector, () => loadMcpTokenServers({ kind: "self" }));
    assert.deepEqual(
      offered.map((server) => [server.serverId, server.level, server.usefulFrom]),
      [[readable.id, "read", "read"]],
    );
    await assert.rejects(
      runAsPrincipal(connector, () => loadMcpTokenServers({ kind: "member", id: member.id })),
      forbidden,
    );
    await assert.rejects(
      runAsPrincipal(stranger, () => loadMcpTokenServers({ kind: "self" })),
      forbidden,
    );

    const create = (session: typeof connector, input: Record<string, unknown>) =>
      runAsPrincipal(session, () => createMcpToken({ name: uniqueName("token"), target: { kind: "self" }, ...input }));
    await assert.rejects(
      create(connector, { target: { kind: "member", id: member.id }, servers: [{ serverId: full.id, access: "read" }] }),
      forbidden,
    );
    await assert.rejects(create(connector, { servers: [{ serverId: full.id, access: "read" }] }), forbidden);
    await assert.rejects(create(connector, { servers: [{ serverId: readable.id, access: "write" }] }), forbidden);
    await assert.rejects(create(connector, { servers: [{ serverId: readable.id, access: "read" }], systemPermissions: ["keys:read"] }));
    await assert.rejects(create(stranger, { servers: [{ serverId: readable.id, access: "read" }] }), forbidden);
    const binderOnly = sessionOf(await data.user({ orgId: org.id }), {
      permissions: ["keys:read", "keys:manage", "tenancy:read", "tenancy:manage"],
    });
    await assert.rejects(create(binderOnly, { servers: [{ serverId: readable.id, access: "read" }] }), forbidden);

    const own = await create(connector, { servers: [{ serverId: readable.id, access: "read" }] });
    assert.deepEqual(own.token.owner.kind, "self");
    const other = await create(admin, { servers: [{ serverId: readable.id, access: "read" }] });

    const listed = await runAsPrincipal(connector, () => loadMcpTokensPage());
    assert.deepEqual(
      listed.tokens.map((token) => token.id),
      [own.token.id],
    );
    await assert.rejects(
      runAsPrincipal(connector, () => rotateMcpToken(other.token.id)),
      failsWith("NOT_FOUND"),
    );
    await assert.rejects(
      runAsPrincipal(connector, () => revokeMcpToken(other.token.id)),
      failsWith("NOT_FOUND"),
    );
    const rotated = await runAsPrincipal(connector, () => rotateMcpToken(own.token.id));
    assert.equal((await authenticateBearer(rotated.secret)).key?.token_id, own.token.id);
    await runAsPrincipal(connector, () => revokeMcpToken(own.token.id));
    await assert.rejects(authenticateBearer(rotated.secret), GateError);
    assert.equal(await keyCount(other.token.id), 1);
  } finally {
    await db.orm.public.McpServer.where((row) => row.id.in(servers.map((server) => server.id))).deleteAndCount();
    await data.cleanup();
  }
});

test("a platform rule save never deletes or widens an access token's narrowing", async () => {
  const data = new TestData();
  const servers = await Promise.all(["narrowed"].map(serverRow));
  const [server] = servers as [(typeof servers)[0]];
  try {
    const org = await data.org();
    const team = await data.team(org.id);
    const member = await data.member(org.id, team.id);
    const admin = sessionOf(await data.user({ orgId: org.id }), { permissions: MANAGER });
    const platform = sessionOf(await data.user(), { owner: true });
    await db.orm.public.McpAssignment.createAndCount([{ serverId: server.id, orgId: org.id, access: "all" }]);
    const issued = await runAsPrincipal(admin, () =>
      createMcpToken({
        name: uniqueName("token"),
        target: { kind: "member", id: member.id },
        servers: [{ serverId: server.id, access: "read" }],
      }),
    );
    assert.deepEqual(await reach(await authenticateBearer(issued.secret)), { [server.id]: ["search"] });

    const targets = await runAsPrincipal(platform, () => loadMcpTargets());
    assert.equal(
      targets.options.key.some((option) => option.id === issued.token.id),
      false,
    );
    const listed = await runAsPrincipal(platform, () => loadMcpServerList());
    const view = listed.servers.find((row) => row.id === server.id);
    assert.deepEqual(
      view?.assignments.map((rule) => rule.scope),
      ["org"],
    );

    await runAsPrincipal(platform, () =>
      saveMcpAssignments({ serverId: server.id, defaultAccess: "all", assignments: [{ scope: "org", id: org.id, access: "all" }] }),
    );
    await runAsPrincipal(platform, () => saveMcpAssignments({ serverId: server.id, defaultAccess: "all", assignments: [] }));
    const kept = await db.orm.public.McpAssignment.where({ serverId: server.id, keyId: issued.token.id }).first();
    assert.equal(kept?.access, "read");
    assert.deepEqual(await reach(await authenticateBearer(issued.secret)), { [server.id]: ["search"] });
    await assert.rejects(
      runAsPrincipal(platform, () =>
        saveMcpAssignments({ serverId: server.id, defaultAccess: "all", assignments: [{ scope: "key", id: issued.token.id, access: "all" }] }),
      ),
      failsWith("NOT_FOUND"),
    );
    const company = sessionOf(await data.user({ orgId: org.id }), { permissions: ["mcp:install"] });
    await runAsPrincipal(company, () => saveMcpAssignments({ serverId: server.id, defaultAccess: "none", assignments: [] }));
    assert.equal((await db.orm.public.McpAssignment.where({ serverId: server.id, keyId: issued.token.id }).first())?.access, "read");
    assert.deepEqual(await reach(await authenticateBearer(issued.secret)), { [server.id]: ["search"] });

    const access = await runAsPrincipal(admin, () => loadKeyMcpAccess(issued.token.id));
    assert.equal(access.chain.keyNarrowsOnly, true);
    assert.deepEqual(access.chain.serverIds, [server.id]);
  } finally {
    await db.orm.public.McpServer.where((row) => row.id.in(servers.map((server) => server.id))).deleteAndCount();
    await data.cleanup();
  }
});

test("an owner's MCP access follows the company workspace, a non-owner's key never switches company", async () => {
  const data = new TestData();
  const servers = await Promise.all(["workspace"].map(serverRow));
  const [server] = servers as [(typeof servers)[0]];
  try {
    const org = await data.org();
    const other = await data.org();
    const ownerUser = await data.user({ isOwner: true });
    const owner = { ...sessionOf(ownerUser, { owner: true }), workspaceOrgId: org.id };
    await db.orm.public.McpAssignment.createAndCount([{ serverId: server.id, orgId: org.id, access: "read" }]);

    assert.equal(consolePrincipal(owner).orgId, org.id);
    assert.deepEqual(await reach(consolePrincipal(owner)), { [server.id]: ["search"] });
    const issued = await runAsPrincipal(owner, () =>
      createMcpToken({ name: uniqueName("token"), target: { kind: "self" }, servers: [{ serverId: server.id, access: "read" }] }),
    );
    const principal = await authenticateBearer(issued.secret);
    assert.equal(principal.orgId, org.id);
    assert.equal(principal.userId, ownerUser.id);
    assert.deepEqual(await reach(principal), { [server.id]: ["search"] });
    const access = await runAsPrincipal(owner, () => loadKeyMcpAccess(issued.token.id));
    assert.equal(access.company, org.id);

    const member = await data.user({ orgId: other.id });
    const smuggled = await data.key({ userId: member.id, orgId: org.id });
    const resolved = await keyPrincipal(smuggled.id);
    assert.equal(resolved?.orgId, other.id);
    assert.deepEqual(await reach(resolved!), {});
  } finally {
    await db.orm.public.McpServer.where((row) => row.id.in(servers.map((server) => server.id))).deleteAndCount();
    await data.cleanup();
  }
});
