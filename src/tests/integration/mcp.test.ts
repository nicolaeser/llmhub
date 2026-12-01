import assert from "node:assert/strict";
import { after, test } from "node:test";
import db from "@/lib/db/prisma";
import { isUniqueViolation } from "@/lib/db/errors";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { adoptMcpAccessLevels } from "@/lib/bootstrap/mcp-access-levels";
import { saveMcpPermissions } from "@/lib/mcp/catalog";
import { loadKeyMcpAccess, saveKeyMcpAccess } from "@/lib/mcp/key-access";
import {
  createHostedMcpServer,
  createMcpServer,
  deleteMcpServer,
  loadCompanyMcpServers,
  loadMcpServerList,
  saveCompanyMcpInstallation,
  saveMcpAssignments,
} from "@/lib/mcp/servers";
import { loadMcpServers } from "@/lib/mcp/toolset";
import { closeDatabase, ownerSession, uniqueName } from "./support/database";

after(closeDatabase);

const TOOLS = ["search", "fetch", "delete"].map((name) => ({
  name,
  title: "",
  description: name,
  inputSchema: { type: "object" },
}));

function toolNames(result: Awaited<ReturnType<typeof loadMcpServers>>, serverId: string): string[] | null {
  const found = result.servers.find((item) => item.serverId === serverId);
  return found ? found.tools.map((tool) => tool.name) : null;
}

test("MCP access levels reach down the tenancy chain and lower levels only narrow them", async () => {
  const owner = await ownerSession();
  const org = await db.orm.public.Organization.create({ alias: uniqueName("org") });
  const other = await db.orm.public.Organization.create({ alias: uniqueName("other") });
  const team = await db.orm.public.Team.create({ alias: uniqueName("team"), orgId: org.id });
  const project = await db.orm.public.Project.create({ alias: uniqueName("project"), orgId: org.id, teamId: team.id });
  const member = await db.orm.public.Member.create({ name: uniqueName("person"), orgId: org.id, teamId: team.id });
  const key = (data: object) =>
    db.orm.public.VirtualKey.create({ hash: uniqueName("hash"), prefix: "sk-it", ...data });
  const projectKey = await key({ projectId: project.id, orgId: org.id, teamId: team.id });
  const personKey = await key({ memberId: member.id, orgId: org.id, teamId: team.id });
  const otherKey = await key({ orgId: other.id });
  let serverId = "";
  try {
    const created = await runAsPrincipal(owner, () =>
      createMcpServer({
        name: uniqueName("srv").slice(0, 40),
        description: "",
        url: "http://127.0.0.1:1/mcp",
        authType: "bearer",
        authHeader: "",
        secret: "very-secret-token",
        clearSecret: false,
        internal: true,
        enabled: true,
        toolsRestricted: false,
        allowedTools: [],
      }),
    );
    serverId = created.server.id;
    assert.equal(created.server.hasSecret, true);
    assert.equal(created.server.status, "error");
    assert.ok(!JSON.stringify(created.server).includes("very-secret-token"));
    const stored = await db.orm.public.McpServer.where({ id: serverId }).firstOrThrow();
    assert.ok(stored.authSecret.startsWith("enc1:"));
    await db.orm.public.McpServer.where({ id: serverId }).update({ tools: TOOLS, lastError: "", refreshedAt: new Date() });

    const saved = await runAsPrincipal(owner, () =>
      saveMcpAssignments({
        serverId,
        defaultAccess: "none",
        assignments: [
          { scope: "org", id: org.id, access: "all" },
          { scope: "team", id: team.id, access: "inherit", blockedTools: ["delete"] },
          { scope: "member", id: member.id, access: "none" },
          { scope: "key", id: otherKey.id, access: "all", blockedTools: ["fetch", "fetch", "ghost"] },
          { scope: "project", id: project.id, access: "inherit" },
        ],
      }),
    );
    assert.equal(saved.server.assignments.length, 4);
    assert.deepEqual(saved.server.assignments.find((row) => row.scope === "key")?.blockedTools, ["fetch"]);

    const chain = (input: Partial<Record<"orgId" | "teamId" | "projectId" | "memberId" | "keyId", string>>) => ({
      orgId: "",
      teamId: "",
      projectId: "",
      memberId: "",
      keyId: "",
      ...input,
    });
    const viaProject = await loadMcpServers(chain({ orgId: org.id, teamId: team.id, projectId: project.id, keyId: projectKey.id }));
    assert.deepEqual(toolNames(viaProject, serverId), ["search", "fetch"]);
    assert.equal(viaProject.records.get(serverId)?.url, "http://127.0.0.1:1/mcp");
    const viaPerson = await loadMcpServers(chain({ orgId: org.id, teamId: team.id, memberId: member.id, keyId: personKey.id }));
    assert.equal(toolNames(viaPerson, serverId), null);
    const viaOther = await loadMcpServers(chain({ orgId: other.id, keyId: otherKey.id }));
    assert.deepEqual(toolNames(viaOther, serverId), ["search", "delete"]);
    const stranger = await loadMcpServers(chain({ orgId: other.id }));
    assert.equal(toolNames(stranger, serverId), null);

    await assert.rejects(
      runAsPrincipal(owner, () =>
        saveMcpAssignments({ serverId, defaultAccess: "none", assignments: [{ scope: "team", id: "missing", access: "all" }] }),
      ),
      /NOT_FOUND/,
    );
    await assert.rejects(
      db.orm.public.McpAssignment.create({ serverId, orgId: org.id }),
      (err: unknown) => isUniqueViolation(err, "McpAssignment_serverId_orgId_key"),
    );

    await db.orm.public.VirtualKey.where({ id: personKey.id }).delete();
    await db.orm.public.Member.where({ id: member.id }).delete();
    assert.equal((await db.orm.public.McpAssignment.where({ serverId }).all()).length, 3);

    await runAsPrincipal(owner, () => saveMcpAssignments({ serverId, defaultAccess: "all", assignments: [] }));
    const global = await loadMcpServers(chain({ orgId: other.id }));
    assert.deepEqual(toolNames(global, serverId), ["search", "fetch", "delete"]);

    const list = await runAsPrincipal(owner, () => loadMcpServerList());
    assert.equal(list.canManage, true);
    assert.ok(list.servers.some((row) => row.id === serverId && row.global && row.defaultAccess === "all"));

    await runAsPrincipal(owner, () => deleteMcpServer(serverId));
    assert.equal((await db.orm.public.McpAssignment.where({ serverId }).all()).length, 0);
    serverId = "";
  } finally {
    if (serverId) await db.orm.public.McpServer.where({ id: serverId }).delete();
    await db.orm.public.VirtualKey.where((row) => row.id.in([projectKey.id, personKey.id, otherKey.id])).deleteAndCount();
    await db.orm.public.Member.where({ id: member.id }).deleteAndCount();
    await db.orm.public.Project.where({ id: project.id }).delete();
    await db.orm.public.Team.where({ id: team.id }).delete();
    await db.orm.public.Organization.where((row) => row.id.in([org.id, other.id])).deleteAndCount();
    await db.orm.public.GatewayAuditLog.where({ objectType: "mcp_server", actor: owner.user.id }).deleteAndCount();
    await db.orm.public.User.where({ id: owner.user.id }).delete();
  }
});

test("tool classification sorts tools into levels and old role rules are adopted at boot", async () => {
  const owner = await ownerSession();
  const org = await db.orm.public.Organization.create({ alias: uniqueName("org") });
  const key = await db.orm.public.VirtualKey.create({ hash: uniqueName("hash"), prefix: "sk-it", orgId: org.id });
  const server = await db.orm.public.McpServer.create({
    name: uniqueName("levels").slice(0, 40),
    url: "http://127.0.0.1:1/mcp",
    internal: true,
    refreshedAt: new Date(),
    tools: [
      { name: "list", title: "", description: "", inputSchema: { type: "object" } },
      { name: "close", title: "", description: "", inputSchema: { type: "object" } },
      { name: "purge", title: "", description: "", inputSchema: { type: "object" }, hint: "read" },
    ],
  });
  const chain = { orgId: org.id, teamId: "", projectId: "", memberId: "", keyId: key.id };
  const reached = async () => {
    const result = await loadMcpServers(chain);
    return result.servers.find((item) => item.serverId === server.id)?.tools.map((tool) => tool.name) ?? null;
  };
  try {
    await runAsPrincipal(owner, () =>
      saveMcpAssignments({ serverId: server.id, defaultAccess: "none", assignments: [{ scope: "key", id: key.id, access: "read" }] }),
    );
    assert.equal(await reached(), null);

    await runAsPrincipal(owner, () =>
      saveMcpPermissions({ serverId: server.id, toolActions: { list: "read", close: "write", purge: "delete", ghost: "read" } }),
    );
    const stored = await db.orm.public.McpServer.where({ id: server.id }).firstOrThrow();
    assert.deepEqual(stored.toolActions, { list: "read", close: "write", purge: "delete" });
    assert.deepEqual(await reached(), ["list"]);

    await runAsPrincipal(owner, () =>
      saveMcpAssignments({
        serverId: server.id,
        defaultAccess: "none",
        assignments: [
          { scope: "org", id: org.id, access: "write" },
          { scope: "key", id: key.id, access: "all" },
        ],
      }),
    );
    assert.deepEqual(await reached(), ["list", "close"]);
    const rows = await db.orm.public.McpAssignment.where({ serverId: server.id })
      .orderBy((row) => row.keyId.asc())
      .all();
    assert.deepEqual(
      rows.map((row) => [row.access, row.mode, row.blockedActions]),
      [
        ["all", "allow", []],
        ["write", "allow", ["delete"]],
      ],
    );

    await db.orm.public.McpAssignment.where({ serverId: server.id }).deleteAndCount();
    const reader = await db.orm.public.McpRole.create({
      serverId: server.id,
      key: "reader",
      name: "Reader",
      actions: ["read"],
      tools: ["purge"],
      builtin: true,
    });
    await db.orm.public.McpAssignment.createAndCount([
      { serverId: server.id, orgId: org.id, mode: "allow", roleId: reader.id },
      { serverId: server.id, keyId: key.id, mode: "block", blockedActions: ["delete"] },
    ]);
    assert.equal(await reached(), null);
    assert.equal(await adoptMcpAccessLevels(), 2);
    assert.equal(await adoptMcpAccessLevels(), 0);
    const adopted = await db.orm.public.McpAssignment.where({ serverId: server.id })
      .orderBy((row) => row.keyId.asc())
      .all();
    assert.deepEqual(
      adopted.map((row) => [row.access, row.extraTools, row.blockedTools]),
      [
        ["inherit", [], ["purge"]],
        ["read", ["purge"], []],
      ],
    );
    assert.deepEqual(await reached(), ["list"]);
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).delete();
    await db.orm.public.VirtualKey.where({ id: key.id }).delete();
    await db.orm.public.Organization.where({ id: org.id }).delete();
    await db.orm.public.GatewayAuditLog.where({ objectType: "mcp_server", actor: owner.user.id }).deleteAndCount();
    await db.orm.public.User.where({ id: owner.user.id }).delete();
  }
});

test("a key's own level narrows, grants, or blocks a server tool by tool", async () => {
  const owner = await ownerSession();
  const org = await db.orm.public.Organization.create({ alias: uniqueName("org") });
  const member = await db.orm.public.Member.create({ name: uniqueName("person"), orgId: org.id });
  const key = await db.orm.public.VirtualKey.create({ hash: uniqueName("hash"), prefix: "sk-it", memberId: member.id, orgId: org.id });
  const servers = await Promise.all(
    ["keyed", "other"].map((label) =>
      db.orm.public.McpServer.create({
        name: uniqueName(label).slice(0, 40),
        url: "http://127.0.0.1:1/mcp",
        internal: true,
        tools: TOOLS,
        toolActions: { search: "read", fetch: "read", delete: "delete" },
        refreshedAt: new Date(),
      }),
    ),
  );
  const [server, other] = servers;
  const chain = { orgId: org.id, teamId: "", projectId: "", memberId: member.id, keyId: key.id };
  try {
    await runAsPrincipal(owner, () =>
      saveMcpAssignments({ serverId: server!.id, defaultAccess: "none", assignments: [{ scope: "org", id: org.id, access: "all" }] }),
    );
    const before = await runAsPrincipal(owner, () => loadKeyMcpAccess(key.id));
    assert.deepEqual(before.chain, chain);
    const entry = before.servers.find((row) => row.serverId === server!.id)!;
    assert.equal(entry.rule, null);
    assert.deepEqual(entry.inherited.map((rule) => [rule.scope, rule.access]), [["org", "all"]]);
    assert.equal(entry.tools.find((tool) => tool.name === "delete")?.action, "delete");
    assert.deepEqual(toolNames(await loadMcpServers(chain), server!.id), ["search", "fetch", "delete"]);

    const narrowed = await runAsPrincipal(owner, () =>
      saveKeyMcpAccess({
        keyId: key.id,
        servers: [{ serverId: server!.id, access: "read", blockedTools: ["fetch", "missing"] }],
      }),
    );
    const narrowedRule = narrowed.servers.find((row) => row.serverId === server!.id)?.rule;
    assert.equal(narrowedRule?.access, "read");
    assert.deepEqual(narrowedRule?.blockedTools, ["fetch"]);
    assert.deepEqual(toolNames(await loadMcpServers(chain), server!.id), ["search"]);

    const granted = await runAsPrincipal(owner, () =>
      saveKeyMcpAccess({ keyId: key.id, servers: [{ serverId: other!.id, access: "read" }] }),
    );
    assert.equal(granted.servers.find((row) => row.serverId === other!.id)?.rule?.access, "read");
    assert.deepEqual(toolNames(await loadMcpServers(chain), other!.id), ["search", "fetch"]);
    assert.deepEqual(toolNames(await loadMcpServers(chain), server!.id), ["search"]);

    await assert.rejects(
      runAsPrincipal(owner, () =>
        saveKeyMcpAccess({ keyId: key.id, servers: [{ serverId: server!.id, access: "allow" }] }),
      ),
      /VALIDATION/,
    );
    await assert.rejects(
      runAsPrincipal(owner, () => saveKeyMcpAccess({ keyId: "missing", servers: [] })),
      /NOT_FOUND/,
    );

    await runAsPrincipal(owner, () =>
      saveKeyMcpAccess({ keyId: key.id, servers: [{ serverId: server!.id, access: "none" }] }),
    );
    assert.equal(toolNames(await loadMcpServers(chain), server!.id), null);

    const cleared = await runAsPrincipal(owner, () =>
      saveKeyMcpAccess({
        keyId: key.id,
        servers: [
          { serverId: server!.id, access: "inherit" },
          { serverId: other!.id, access: "inherit" },
        ],
      }),
    );
    assert.ok(cleared.servers.every((row) => row.rule === null));
    assert.equal((await db.orm.public.McpAssignment.where({ keyId: key.id }).all()).length, 0);
    assert.deepEqual(toolNames(await loadMcpServers(chain), server!.id), ["search", "fetch", "delete"]);
    assert.equal(toolNames(await loadMcpServers(chain), other!.id), null);
  } finally {
    await db.orm.public.McpServer.where((row) => row.id.in(servers.map((row) => row.id))).deleteAndCount();
    await db.orm.public.VirtualKey.where({ id: key.id }).delete();
    await db.orm.public.Member.where({ id: member.id }).delete();
    await db.orm.public.Organization.where({ id: org.id }).delete();
    await db.orm.public.GatewayAuditLog.where({ actor: owner.user.id }).deleteAndCount();
    await db.orm.public.User.where({ id: owner.user.id }).delete();
  }
});

test("a company connects its own key to an offered server from the company pages", async () => {
  const owner = await ownerSession();
  const org = await db.orm.public.Organization.create({ alias: uniqueName("org") });
  const offered = await db.orm.public.McpServer.create({
    name: uniqueName("offered").slice(0, 40),
    url: "http://127.0.0.1:1/mcp",
    internal: true,
    template: true,
    tools: TOOLS,
  });
  const plain = await db.orm.public.McpServer.create({
    name: uniqueName("plain").slice(0, 40),
    url: "http://127.0.0.1:1/mcp",
    internal: true,
    tools: TOOLS,
  });

  try {
    const listed = await runAsPrincipal(owner, () => loadCompanyMcpServers(org.id));
    assert.equal(listed.company.id, org.id);
    assert.equal(listed.canInstall, true);
    assert.ok(listed.servers.some((row) => row.id === offered.id));
    assert.ok(!listed.servers.some((row) => row.id === plain.id));
    const saved = await runAsPrincipal(owner, () =>
      saveCompanyMcpInstallation({
        serverId: offered.id,
        orgId: org.id,
        enabled: true,
        baseUrl: "",
        authType: "bearer",
        authHeader: "",
        secret: "company-secret-token",
      }),
    );
    const installation = saved.server.installations.find((row) => row.orgId === org.id);
    assert.equal(installation?.hasSecret, true);
    assert.ok(saved.server.installations.every((row) => row.orgId === org.id));
    assert.ok(!JSON.stringify(saved).includes("company-secret-token"));
    await assert.rejects(runAsPrincipal(owner, () => loadCompanyMcpServers("missing-org")), /ORG_NOT_FOUND/);
  } finally {
    await db.orm.public.McpServer.where((row) => row.id.in([offered.id, plain.id])).deleteAndCount();
    await db.orm.public.Organization.where({ id: org.id }).delete();
    await db.orm.public.GatewayAuditLog.where({ actor: owner.user.id }).deleteAndCount();
    await db.orm.public.User.where({ id: owner.user.id }).delete();
  }
});

test("a shared hosted server reaches a company rule once the company connects with the default parameter name", async () => {
  const owner = await ownerSession();
  const org = await db.orm.public.Organization.create({ alias: uniqueName("org") });
  const key = await db.orm.public.VirtualKey.create({ hash: uniqueName("hash"), prefix: "sk-it", orgId: org.id });
  const route = (name: string, action: "read" | "write", method: string) => ({
    name,
    title: name,
    description: name,
    action,
    method,
    path: `/items/${name}`,
    query: [],
    inputSchema: { type: "object", properties: {}, required: [] },
  });
  let serverId = "";
  try {
    const created = await runAsPrincipal(owner, () =>
      createHostedMcpServer({
        name: uniqueName("shared").slice(0, 40),
        description: "",
        baseUrl: "https://api.example.com/v1",
        internal: false,
        authType: "query",
        authHeader: "api_key",
        tools: [route("list_items", "read", "GET"), route("create_item", "write", "POST")],
        template: true,
        defaultAccess: "none",
        assignments: [{ scope: "org", id: org.id, access: "read" }],
      }),
    );
    serverId = created.server.id;
    assert.equal(created.server.defaultAccess, "none");
    assert.deepEqual(
      created.server.assignments.map((row) => [row.scope, row.id, row.access]),
      [["org", org.id, "read"]],
    );
    const chain = { orgId: org.id, teamId: "", projectId: "", memberId: "", keyId: key.id };
    assert.equal(toolNames(await loadMcpServers(chain), serverId), null);

    const connect = (authHeader: string) =>
      runAsPrincipal(owner, () =>
        saveCompanyMcpInstallation({ serverId, orgId: org.id, enabled: true, baseUrl: "", authType: "query", authHeader, secret: "company-key" }),
      );
    const saved = await connect("");
    assert.equal(saved.server.installations[0]?.authHeader, "");
    const reached = await loadMcpServers(chain);
    assert.deepEqual(toolNames(reached, serverId), ["list_items"]);
    assert.equal(reached.records.get(serverId)?.authHeader, "api_key");

    await connect("token");
    assert.equal((await loadMcpServers(chain)).records.get(serverId)?.authHeader, "token");
    await assert.rejects(
      runAsPrincipal(owner, () =>
        saveCompanyMcpInstallation({ serverId, orgId: org.id, enabled: true, baseUrl: "", authType: "header", authHeader: "", secret: "x" }),
      ),
      /VALIDATION/,
    );
  } finally {
    if (serverId) await db.orm.public.McpServer.where({ id: serverId }).delete();
    await db.orm.public.VirtualKey.where({ id: key.id }).delete();
    await db.orm.public.Organization.where({ id: org.id }).delete();
    await db.orm.public.GatewayAuditLog.where({ actor: owner.user.id }).deleteAndCount();
    await db.orm.public.User.where({ id: owner.user.id }).delete();
  }
});

test("a remote MCP server signs in with an encrypted token in the address", async () => {
  const owner = await ownerSession();
  let serverId = "";
  try {
    const created = await runAsPrincipal(owner, () =>
      createMcpServer({
        name: uniqueName("token").slice(0, 40),
        description: "",
        url: "http://127.0.0.1:1/mcp",
        authType: "query",
        authHeader: "token",
        secret: "address-token-SECRET",
        clearSecret: false,
        internal: true,
        enabled: true,
        toolsRestricted: false,
        allowedTools: [],
      }),
    );
    serverId = created.server.id;
    assert.equal(created.server.authType, "query");
    assert.equal(created.server.authHeader, "token");
    assert.equal(created.server.hasSecret, true);
    assert.ok(!JSON.stringify(created.server).includes("address-token-SECRET"));
    const stored = await db.orm.public.McpServer.where({ id: serverId }).firstOrThrow();
    assert.equal(stored.url, "http://127.0.0.1:1/mcp");
    assert.ok(stored.authSecret.startsWith("enc1:"));
    assert.ok(!stored.lastError.includes("SECRET"));
  } finally {
    if (serverId) await db.orm.public.McpServer.where({ id: serverId }).delete();
    await db.orm.public.GatewayAuditLog.where({ actor: owner.user.id }).deleteAndCount();
    await db.orm.public.User.where({ id: owner.user.id }).delete();
  }
});
