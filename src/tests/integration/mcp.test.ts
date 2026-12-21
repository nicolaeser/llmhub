import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { isUniqueViolation } from "@/lib/db/errors";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { saveMcpPermissions } from "@/lib/mcp/catalog";
import { adoptMcpAccessRework, MCP_ACCESS_REWORK_ADOPTED } from "@/lib/bootstrap/mcp-access";
import { changeCredentialMode, saveServerTemplate } from "@/lib/mcp/catalog-console";
import { mcpCapabilities } from "@/lib/mcp/capabilities";
import { loadKeyMcpAccess, saveKeyMcpAccess } from "@/lib/mcp/key-access";
import {
  createHostedMcpServer,
  createMcpServer,
  deleteMcpServer,
  loadCompanyMcpServers,
  loadMcpServerList,
  loadMcpTargets,
  saveCompanyMcpInstallation,
  saveMcpAssignments,
} from "@/lib/mcp/servers";
import { loadMcpServers } from "@/lib/mcp/toolset";
import { closeDatabase, ownerSession, uniqueName } from "./support/database";
import { sessionOf, TestData } from "./support/fixtures";

afterAll(closeDatabase);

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
  const key = (data: object) => db.orm.public.VirtualKey.create({ hash: uniqueName("hash"), prefix: "sk-it", ...data });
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
    await assert.rejects(db.orm.public.McpAssignment.create({ serverId, orgId: org.id }), (err: unknown) =>
      isUniqueViolation(err, "McpAssignment_serverId_orgId_key"),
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

test("tool classification sorts tools into levels", async () => {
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
      rows.map((row) => [row.access, row.extraTools, row.blockedTools]),
      [
        ["all", [], []],
        ["write", [], []],
      ],
    );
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
    assert.deepEqual(before.chain, { ...chain, serverIds: [], keyNarrowsOnly: false });
    const entry = before.servers.find((row) => row.serverId === server!.id)!;
    assert.equal(entry.rule, null);
    assert.deepEqual(
      entry.inherited.map((rule) => [rule.scope, rule.access]),
      [["org", "all"]],
    );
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

    const granted = await runAsPrincipal(owner, () => saveKeyMcpAccess({ keyId: key.id, servers: [{ serverId: other!.id, access: "read" }] }));
    assert.equal(granted.servers.find((row) => row.serverId === other!.id)?.rule?.access, "read");
    assert.deepEqual(toolNames(await loadMcpServers(chain), other!.id), ["search", "fetch"]);
    assert.deepEqual(toolNames(await loadMcpServers(chain), server!.id), ["search"]);

    await assert.rejects(
      runAsPrincipal(owner, () => saveKeyMcpAccess({ keyId: key.id, servers: [{ serverId: server!.id, access: "allow" }] })),
      /VALIDATION/,
    );
    await assert.rejects(
      runAsPrincipal(owner, () => saveKeyMcpAccess({ keyId: "missing", servers: [] })),
      /NOT_FOUND/,
    );

    await runAsPrincipal(owner, () => saveKeyMcpAccess({ keyId: key.id, servers: [{ serverId: server!.id, access: "none" }] }));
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
    credentialMode: "company",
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
    assert.deepEqual([saved.test?.target, saved.test?.connected, saved.test?.error], ["installation", false, "MCP_UNREACHABLE"]);
    assert.equal(installation?.lastError, "MCP_UNREACHABLE");
    assert.ok(installation?.checkedAt);
    assert.equal((await db.orm.public.McpServer.where({ id: offered.id }).firstOrThrow()).lastError, "");
    assert.ok(saved.server.installations.every((row) => row.orgId === org.id));
    assert.ok(!JSON.stringify(saved).includes("company-secret-token"));
    await assert.rejects(
      runAsPrincipal(owner, () => loadCompanyMcpServers("missing-org")),
      /ORG_NOT_FOUND/,
    );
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
        saveCompanyMcpInstallation({
          serverId,
          orgId: org.id,
          enabled: true,
          baseUrl: "",
          authType: "query",
          authHeader,
          secret: "company-key",
        }),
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

test("console users can hold a rule, company callers only reach their own users, and platform installers name the company", async () => {
  const data = new TestData();
  const server = await db.orm.public.McpServer.create({
    name: uniqueName("users").slice(0, 40),
    url: "http://127.0.0.1:1/mcp",
    internal: true,
    tools: TOOLS,
    toolActions: { search: "read", fetch: "read", delete: "delete" },
    refreshedAt: new Date(),
  });
  try {
    const org = await data.org();
    const other = await data.org();
    const team = await data.team(org.id);
    const member = await data.member(org.id, team.id);
    const ada = await data.user({ orgId: org.id });
    const stranger = await data.user({ orgId: other.id });
    const platform = sessionOf(await data.user(), { owner: true });
    const installer = sessionOf(await data.user({ orgId: org.id }), { permissions: ["mcp:read", "mcp:install"] });
    const platformInstaller = sessionOf(await data.user(), { permissions: ["mcp:read", "mcp:install"] });

    await runAsPrincipal(platform, () =>
      saveMcpAssignments({ serverId: server.id, defaultAccess: "none", assignments: [{ scope: "user", id: ada.id, access: "read" }] }),
    );
    const chain = { orgId: org.id, teamId: "", projectId: "", memberId: "", keyId: "" };
    assert.deepEqual(toolNames(await loadMcpServers({ ...chain, userId: ada.id }), server.id), ["search", "fetch"]);
    assert.equal(toolNames(await loadMcpServers({ ...chain, userId: stranger.id }), server.id), null);
    assert.equal(toolNames(await loadMcpServers({ ...chain, teamId: team.id, memberId: member.id, userId: ada.id }), server.id), null);

    const targets = await runAsPrincipal(installer, () => loadMcpTargets());
    assert.ok(targets.options.user.some((option) => option.id === ada.id));
    assert.equal(
      targets.options.user.some((option) => option.id === stranger.id),
      false,
    );
    assert.ok(targets.options.org.every((option) => option.id === org.id));
    await assert.rejects(
      runAsPrincipal(installer, () =>
        saveMcpAssignments({ serverId: server.id, defaultAccess: "none", assignments: [{ scope: "user", id: stranger.id, access: "all" }] }),
      ),
      /NOT_FOUND/,
    );
    await assert.rejects(
      runAsPrincipal(installer, () => loadMcpTargets({ orgId: other.id })),
      /FORBIDDEN/,
    );

    await assert.rejects(
      runAsPrincipal(platformInstaller, () => saveMcpAssignments({ serverId: server.id, defaultAccess: "all", assignments: [] })),
      /FORBIDDEN/,
    );
    const scoped = await runAsPrincipal(platformInstaller, () => loadMcpTargets({ orgId: org.id }));
    assert.equal(scoped.companyId, org.id);
    assert.equal(
      scoped.options.user.some((option) => option.id === stranger.id),
      false,
    );
    const saved = await runAsPrincipal(platformInstaller, () =>
      saveMcpAssignments({
        serverId: server.id,
        orgId: org.id,
        defaultAccess: "all",
        assignments: [
          { scope: "user", id: ada.id, access: "all" },
          { scope: "org", id: org.id, access: "read" },
        ],
      }),
    );
    assert.deepEqual(saved.server.assignments.map((rule) => rule.scope).sort(), ["org", "user"]);
    const stored = await db.orm.public.McpServer.where({ id: server.id }).select("global").firstOrThrow();
    assert.equal(stored.global, false);
    assert.equal((await db.orm.public.McpAssignment.where({ serverId: server.id, userId: ada.id }).firstOrThrow()).access, "all");
    assert.deepEqual(toolNames(await loadMcpServers({ ...chain, userId: ada.id }), server.id), ["search", "fetch"]);

    const capabilities = mcpCapabilities(platformInstaller);
    assert.deepEqual(capabilities.setupCompany, { all: true, orgIds: [] });
    assert.equal(capabilities.managePlatform, false);
    assert.equal(capabilities.reasons.managePlatform, "needsMcpManage");
    assert.deepEqual(mcpCapabilities(installer).setupCompany, { all: false, orgIds: [org.id] });
    assert.equal(mcpCapabilities({ ...platform, workspaceOrgId: org.id }).reasons.managePlatform, "leaveCompanyWorkspace");

    await db.orm.public.User.where({ id: ada.id }).delete();
    assert.equal((await db.orm.public.McpAssignment.where({ serverId: server.id, userId: ada.id }).all()).length, 0);
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
  }
});

test("offering a server to companies changes its credential mode explicitly and audits the change", async () => {
  const owner = await ownerSession();
  const server = await db.orm.public.McpServer.create({
    name: uniqueName("modes").slice(0, 40),
    url: "http://127.0.0.1:1/mcp",
    internal: true,
    authType: "bearer",
    tools: TOOLS,
  });
  try {
    const offered = await runAsPrincipal(owner, () => saveServerTemplate({ id: server.id, template: true }));
    assert.deepEqual([offered.server.credentialMode, offered.server.template], ["company", true]);
    let row = await db.orm.public.McpServer.where({ id: server.id }).firstOrThrow();
    assert.deepEqual([row.credentialMode, row.credentialFallback, row.template], ["company", "none", true]);
    const audit = await db.orm.public.GatewayAuditLog.where({ objectId: server.id, action: "mcp_server.credential_mode" }).firstOrThrow();
    assert.deepEqual(JSON.parse(audit.beforeJson), { credentialMode: "shared", credentialFallback: "none" });
    assert.deepEqual(JSON.parse(audit.afterJson), { credentialMode: "company", credentialFallback: "none" });

    await runAsPrincipal(owner, () => changeCredentialMode({ id: server.id, credentialMode: "person", credentialFallback: "company" }));
    await runAsPrincipal(owner, () => saveServerTemplate({ id: server.id, template: true }));
    row = await db.orm.public.McpServer.where({ id: server.id }).firstOrThrow();
    assert.deepEqual([row.credentialMode, row.credentialFallback, row.template], ["person", "company", true]);
    await runAsPrincipal(owner, () => saveServerTemplate({ id: server.id, template: false }));
    row = await db.orm.public.McpServer.where({ id: server.id }).firstOrThrow();
    assert.deepEqual([row.credentialMode, row.credentialFallback, row.template], ["person", "none", false]);
    await assert.rejects(
      runAsPrincipal(owner, () => changeCredentialMode({ id: server.id, credentialMode: "shared" })),
      /MCP_SECRET_REQUIRED/,
    );
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await db.orm.public.GatewayAuditLog.where({ actor: owner.user.id }).deleteAndCount();
    await db.orm.public.User.where({ id: owner.user.id }).delete();
  }
});

test("the MCP access rework adoption moves settings aliases and offered servers once", async () => {
  const marker = await db.orm.public.Setting.where({ key: MCP_ACCESS_REWORK_ADOPTED }).first();
  const roles = await Promise.all([
    db.orm.public.Role.create({ name: uniqueName("role"), permissions: ["settings:read", "settings:manage"] }),
    db.orm.public.Role.create({ name: uniqueName("role"), permissions: ["keys:read", "keys:manage"] }),
    db.orm.public.Role.create({ name: uniqueName("role"), permissions: ["spend:read"] }),
  ]);
  const legacy = await db.orm.public.McpServer.create({
    name: uniqueName("legacy").slice(0, 40),
    url: "http://127.0.0.1:1/mcp",
    internal: true,
    template: true,
  });
  try {
    await db.orm.public.Setting.where({ key: MCP_ACCESS_REWORK_ADOPTED }).deleteAndCount();
    const adopted = await adoptMcpAccessRework();
    assert.ok(adopted.roles >= 2);
    const byId = new Map(
      (await db.orm.public.Role.where((role) => role.id.in(roles.map((row) => row.id))).all()).map((role) => [role.id, role]),
    );
    assert.deepEqual(byId.get(roles[0]!.id)?.permissions, ["settings:read", "settings:manage", "mcp:read", "mcp:connect", "mcp:manage"]);
    assert.deepEqual(byId.get(roles[1]!.id)?.permissions, ["keys:read", "keys:manage", "mcp:connect"]);
    assert.deepEqual(byId.get(roles[2]!.id)?.permissions, ["spend:read"]);
    assert.equal(byId.get(roles[0]!.id)?.revision, roles[0]!.revision + 1);
    const server = await db.orm.public.McpServer.where({ id: legacy.id }).firstOrThrow();
    assert.deepEqual([server.credentialMode, server.template], ["company", true]);
    await db.orm.public.Role.where({ id: roles[2]!.id }).update({ permissions: ["settings:read"] });
    assert.deepEqual(await adoptMcpAccessRework(), { roles: 0, managementKeys: 0, servers: 0 });
    assert.deepEqual((await db.orm.public.Role.where({ id: roles[2]!.id }).firstOrThrow()).permissions, ["settings:read"]);
  } finally {
    await db.orm.public.Role.where((role) => role.id.in(roles.map((row) => row.id))).deleteAndCount();
    await db.orm.public.McpServer.where({ id: legacy.id }).deleteAndCount();
    if (!marker) await db.orm.public.Setting.where({ key: MCP_ACCESS_REWORK_ADOPTED }).deleteAndCount();
    else await db.orm.public.Setting.createAndCount([{ key: MCP_ACCESS_REWORK_ADOPTED, value: marker.value }], { onConflict: "skip" });
  }
});
