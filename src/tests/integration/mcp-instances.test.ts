import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { adoptMcpInstances, MCP_INSTANCES_ADOPTED } from "@/lib/bootstrap/mcp-instances";
import { instanceSlugFrom } from "@/lib/mcp/instance-slug";
import {
  createMcpInstance,
  deleteMcpInstance,
  listMcpInstances,
  loadVisibleInstances,
  testMcpInstance,
  updateMcpInstance,
} from "@/lib/mcp/instances";
import { savePersonalMcpCredential } from "@/lib/mcp/personal-credentials";
import { saveCompanyMcpInstallation } from "@/lib/mcp/servers";
import { loadMcpServers } from "@/lib/mcp/toolset";
import type { AuthenticatedSession } from "@/types/auth";
import { closeDatabase, uniqueName } from "./support/database";
import { preserveSetting, sessionOf, TestData } from "./support/fixtures";

afterAll(closeDatabase);

const TOOLS = [{ name: "list_vms", title: "", description: "list", inputSchema: { type: "object" } }];

const secretOf = (label: string) => [label, "token", "4f1c9a"].join("-");

function companyServer(name: string, credentialMode = "company") {
  return db.orm.public.McpServer.create({
    name: uniqueName(name).slice(0, 40),
    url: "http://127.0.0.1:1/mcp",
    internal: true,
    global: true,
    template: credentialMode === "company",
    credentialMode,
    tools: TOOLS,
    toolActions: { list_vms: "read" },
    refreshedAt: new Date(),
  });
}

function instanceInput(serverId: string, orgId: string | null, name: string, change: Record<string, unknown> = {}) {
  return {
    serverId,
    orgId,
    name,
    description: "",
    enabled: true,
    baseUrl: `http://127.0.0.1:1/${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    authType: "bearer",
    authHeader: "",
    secret: secretOf(name),
    ...change,
  };
}

async function auditsOf(serverId: string) {
  return db.orm.public.GatewayAuditLog.where({ objectId: serverId })
    .where((row) => row.action.like("mcp_instance.%"))
    .select("action", "beforeJson", "afterJson")
    .all();
}

test("platform and company instances stay apart per company and only editors change them", async () => {
  const data = new TestData();
  const server = await companyServer("pve");
  const actors: AuthenticatedSession[] = [];
  try {
    const orgA = await data.org();
    const orgB = await data.org();
    const platform = sessionOf(await data.user(), { owner: true });
    const adminA = sessionOf(await data.user({ orgId: orgA.id }), { permissions: ["mcp:read", "mcp:install"] });
    const adminB = sessionOf(await data.user({ orgId: orgB.id }), { permissions: ["mcp:read", "mcp:install"] });
    const readerA = sessionOf(await data.user({ orgId: orgA.id }), { permissions: ["mcp:connect"] });
    const ownerInA: AuthenticatedSession = { ...sessionOf(await data.user(), { owner: true }), workspaceOrgId: orgA.id };
    actors.push(platform, adminA, adminB, readerA, ownerInA);

    const shared = await runAsPrincipal(platform, () => createMcpInstance(instanceInput(server.id, null, "pve-01 Frankfurt")));
    assert.equal(shared.instance.slug, "pve-01-frankfurt");
    assert.equal(shared.instance.scope, "platform");
    assert.equal(shared.instance.hasSecret, true);
    assert.deepEqual([shared.test?.connected, shared.test?.error], [false, "MCP_UNREACHABLE"]);
    assert.ok(shared.instance.checkedAt);
    const stored = await db.orm.public.McpInstallation.where({ id: shared.instance.id }).firstOrThrow();
    assert.ok(stored.authSecret.startsWith("enc1:"));
    assert.equal(stored.orgId, null);

    const a1 = await runAsPrincipal(adminA, () => createMcpInstance(instanceInput(server.id, orgA.id, "Acme Host", { slug: "acme" })));
    const a2 = await runAsPrincipal(ownerInA, () => createMcpInstance(instanceInput(server.id, orgA.id, "Acme Backup")));
    const b1 = await runAsPrincipal(adminB, () => createMcpInstance(instanceInput(server.id, orgB.id, "Beta Host")));
    assert.deepEqual([a1.instance.slug, a2.instance.slug, b1.instance.slug], ["acme", "acme-backup", "beta-host"]);

    await assert.rejects(
      runAsPrincipal(adminA, () => createMcpInstance(instanceInput(server.id, orgB.id, "Intruder"))),
      /FORBIDDEN/,
    );
    await assert.rejects(
      runAsPrincipal(adminA, () => createMcpInstance(instanceInput(server.id, null, "Global"))),
      /FORBIDDEN/,
    );
    await assert.rejects(
      runAsPrincipal(ownerInA, () => createMcpInstance(instanceInput(server.id, null, "Global"))),
      /FORBIDDEN/,
    );
    await assert.rejects(
      runAsPrincipal(readerA, () => createMcpInstance(instanceInput(server.id, orgA.id, "Reader"))),
      /FORBIDDEN/,
    );
    await assert.rejects(
      runAsPrincipal(adminB, () => createMcpInstance(instanceInput(server.id, orgB.id, "Dup", { slug: "acme" }))),
      /MCP_INSTANCE_SLUG_TAKEN/,
    );
    await assert.rejects(
      runAsPrincipal(adminB, () => createMcpInstance(instanceInput(server.id, orgB.id, "Reserved", { slug: "default" }))),
      /VALIDATION/,
    );
    await assert.rejects(
      runAsPrincipal(adminA, () =>
        createMcpInstance(instanceInput(server.id, orgA.id, "Metadata", { baseUrl: "http://169.254.169.254/latest" })),
      ),
      /MCP_URL_BLOCKED/,
    );
    await assert.rejects(
      runAsPrincipal(adminA, () => createMcpInstance(instanceInput(server.id, orgA.id, "Empty", { secret: "" }))),
      /MCP_SECRET_REQUIRED/,
    );

    const slugs = (list: Awaited<ReturnType<typeof listMcpInstances>>) => list.instances.map((item) => item.slug).sort();
    assert.deepEqual(slugs(await runAsPrincipal(adminA, () => listMcpInstances({ serverId: server.id }))), [
      "acme",
      "acme-backup",
      "pve-01-frankfurt",
    ]);
    assert.deepEqual(slugs(await runAsPrincipal(adminB, () => listMcpInstances({ serverId: server.id }))), ["beta-host", "pve-01-frankfurt"]);
    assert.deepEqual(slugs(await runAsPrincipal(ownerInA, () => listMcpInstances({ serverId: server.id }))), [
      "acme",
      "acme-backup",
      "pve-01-frankfurt",
    ]);
    await assert.rejects(
      runAsPrincipal(adminB, () => listMcpInstances({ serverId: server.id, orgId: orgA.id })),
      /FORBIDDEN/,
    );
    const all = await runAsPrincipal(platform, () => listMcpInstances({ serverId: server.id }));
    assert.equal(all.instances.length, 4);
    assert.equal(all.canManagePlatform, true);
    const forA = await runAsPrincipal(adminA, () => listMcpInstances({ serverId: server.id }));
    const platformRow = forA.instances.find((item) => item.scope === "platform");
    assert.equal(platformRow?.canEdit, false);
    assert.equal(platformRow?.baseUrl, "http://127.0.0.1:1");
    assert.equal(forA.instances.find((item) => item.slug === "acme")?.canEdit, true);
    const forReader = await runAsPrincipal(readerA, () => listMcpInstances({ serverId: server.id }));
    assert.ok(forReader.instances.every((item) => !item.canEdit));
    assert.ok(!JSON.stringify([all, forA, forReader]).includes(secretOf("Acme Host")));

    const visible = async (orgId: string) =>
      (await loadVisibleInstances(server.id, { orgId, memberId: "", projectId: "", userId: "" })).map((item) => item.slug);
    assert.deepEqual(await visible(orgA.id), ["pve-01-frankfurt", "acme", "acme-backup"]);
    assert.deepEqual(await visible(orgB.id), ["pve-01-frankfurt", "beta-host"]);
    assert.deepEqual(await visible(""), ["pve-01-frankfurt"]);

    await assert.rejects(
      runAsPrincipal(adminB, () =>
        updateMcpInstance({ ...instanceInput(server.id, null, "Taken over"), instanceId: a1.instance.id, secret: "" }),
      ),
      /NOT_FOUND/,
    );
    await assert.rejects(
      runAsPrincipal(adminB, () => deleteMcpInstance({ serverId: server.id, instanceId: a1.instance.id })),
      /NOT_FOUND/,
    );
    await assert.rejects(
      runAsPrincipal(adminB, () => testMcpInstance({ serverId: server.id, instanceId: a1.instance.id })),
      /NOT_FOUND/,
    );
    await assert.rejects(
      runAsPrincipal(adminA, () => deleteMcpInstance({ serverId: server.id, instanceId: shared.instance.id })),
      /FORBIDDEN/,
    );
    const before = await db.orm.public.McpInstallation.where({ id: a1.instance.id }).firstOrThrow();
    const updated = await runAsPrincipal(adminA, () =>
      updateMcpInstance({ ...instanceInput(server.id, null, "Acme Primary"), instanceId: a1.instance.id, secret: "", slug: "acme-primary" }),
    );
    assert.deepEqual([updated.instance.name, updated.instance.slug, updated.instance.hasSecret], ["Acme Primary", "acme-primary", true]);
    const after = await db.orm.public.McpInstallation.where({ id: a1.instance.id }).firstOrThrow();
    assert.equal(after.authSecret, before.authSecret);
    assert.equal(after.orgId, orgA.id);
    await assert.rejects(
      runAsPrincipal(adminA, () =>
        updateMcpInstance({ ...instanceInput(server.id, null, "Clash"), instanceId: a2.instance.id, slug: "beta-host" }),
      ),
      /MCP_INSTANCE_SLUG_TAKEN/,
    );

    const tested = await runAsPrincipal(adminA, () => testMcpInstance({ serverId: server.id, instanceId: a2.instance.id }));
    assert.deepEqual([tested.instanceId, tested.connected, tested.error], [a2.instance.id, false, "MCP_UNREACHABLE"]);
    const draft = await runAsPrincipal(adminA, () =>
      testMcpInstance({
        serverId: server.id,
        orgId: orgA.id,
        draft: { authType: "bearer", secret: secretOf("draft"), baseUrl: "http://169.254.169.254/x" },
      }),
    );
    assert.deepEqual([draft.connected, draft.error], [false, "MCP_URL_BLOCKED"]);

    await runAsPrincipal(adminA, () => deleteMcpInstance({ serverId: server.id, instanceId: a2.instance.id }));
    assert.equal(await db.orm.public.McpInstallation.where({ id: a2.instance.id }).first(), null);

    const audits = await auditsOf(server.id);
    const actions = audits.map((row) => row.action).sort();
    assert.deepEqual([...new Set(actions)].sort(), ["mcp_instance.create", "mcp_instance.delete", "mcp_instance.test", "mcp_instance.update"]);
    const text = JSON.stringify(audits);
    for (const name of ["pve-01 Frankfurt", "Acme Host", "Acme Backup", "Beta Host", "draft"]) assert.ok(!text.includes(secretOf(name)), name);
    assert.ok(!text.includes("enc1:"));
    const created = audits.find((row) => row.action === "mcp_instance.create");
    assert.equal((JSON.parse(created?.afterJson ?? "{}") as { hasSecret?: boolean }).hasSecret, true);
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    for (const actor of actors) await db.orm.public.GatewayAuditLog.where({ actor: actor.user.id }).deleteAndCount();
    await data.cleanup();
  }
});

test("the company installation save keeps one primary instance per company", async () => {
  const data = new TestData();
  const server = await companyServer("legacy");
  try {
    const org = await data.org();
    const owner = sessionOf(await data.user(), { owner: true });
    const save = (secret: string) =>
      runAsPrincipal(owner, () =>
        saveCompanyMcpInstallation({
          serverId: server.id,
          orgId: org.id,
          enabled: true,
          baseUrl: "",
          authType: "bearer",
          authHeader: "",
          secret,
        }),
      );
    await save(secretOf("first"));
    await save(secretOf("second"));
    const rows = await db.orm.public.McpInstallation.where({ serverId: server.id }).all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.name, org.alias);
    assert.ok(rows[0]?.slug?.startsWith("it-org-"));
    const reached = await loadMcpServers({ orgId: org.id, teamId: "", projectId: "", memberId: "", keyId: "" });
    assert.equal(reached.records.get(server.id)?.installationId, rows[0]?.id);
    await db.orm.public.GatewayAuditLog.where({ actor: owner.user.id }).deleteAndCount();
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
  }
});

test("personal credentials are kept per instance", async () => {
  const data = new TestData();
  const server = await companyServer("personal", "person");
  try {
    const org = await data.org();
    const user = await data.user({ orgId: org.id });
    const person = sessionOf(user, { permissions: ["mcp:connect"] });
    const owner = sessionOf(await data.user(), { owner: true });
    const pve = await runAsPrincipal(owner, () => createMcpInstance(instanceInput(server.id, null, "pve-02", { authType: "none", secret: "" })));
    await runAsPrincipal(person, () =>
      savePersonalMcpCredential({ serverId: server.id, authType: "bearer", secret: secretOf("mine-default"), enabled: true }),
    );
    await runAsPrincipal(person, () =>
      savePersonalMcpCredential({
        serverId: server.id,
        instanceId: pve.instance.id,
        authType: "bearer",
        secret: secretOf("mine-pve"),
        enabled: true,
      }),
    );
    const credentials = await db.orm.public.McpUserCredential.where({ serverId: server.id, userId: user.id })
      .select("instanceKey", "installationId")
      .all();
    assert.deepEqual(credentials.map((row) => row.instanceKey).sort(), ["", pve.instance.id].sort());
    assert.ok(credentials.some((row) => row.installationId === pve.instance.id));
    const visible = await loadVisibleInstances(server.id, { orgId: org.id, memberId: "", projectId: "", userId: user.id });
    assert.deepEqual(
      visible.map((item) => [item.slug, item.credential]),
      [
        ["default", "personal"],
        ["pve-02", "personal"],
      ],
    );
    const listed = await runAsPrincipal(person, () => listMcpInstances({ serverId: server.id }));
    assert.equal(listed.instances[0]?.myCredential?.hasSecret, true);
    await runAsPrincipal(owner, () => deleteMcpInstance({ serverId: server.id, instanceId: pve.instance.id }));
    assert.equal(await db.orm.public.McpUserCredential.where({ serverId: server.id, instanceKey: pve.instance.id }).first(), null);
    await db.orm.public.GatewayAuditLog.where({ actor: owner.user.id }).deleteAndCount();
    await db.orm.public.GatewayAuditLog.where({ actor: user.id }).deleteAndCount();
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
  }
});

test("boot adoption gives existing installations unique slugs and names from the company alias", async () => {
  const data = new TestData();
  const restore = await preserveSetting(MCP_INSTANCES_ADOPTED);
  const server = await companyServer("adopt");
  try {
    const alias = uniqueName("Müller GmbH");
    const orgA = await db.orm.public.Organization.create({ alias });
    const orgB = await db.orm.public.Organization.create({ alias });
    const orgC = await data.org();
    await db.orm.public.McpInstallation.create({ serverId: server.id, orgId: orgC.id, name: "Kept", slug: instanceSlugFrom(alias) });
    for (const org of [orgA, orgB]) await db.orm.public.McpInstallation.create({ serverId: server.id, orgId: org.id, authType: "none" });
    await db.orm.public.Setting.where({ key: MCP_INSTANCES_ADOPTED }).deleteAndCount();
    const adopted = await adoptMcpInstances();
    assert.ok(adopted.instances >= 2);
    const rows = await db.orm.public.McpInstallation.where({ serverId: server.id }).select("orgId", "name", "slug").all();
    const byOrg = new Map(rows.map((row) => [row.orgId, row]));
    assert.equal(byOrg.get(orgA.id)?.name, alias);
    assert.equal(byOrg.get(orgB.id)?.name, alias);
    const slugs = rows.map((row) => row.slug);
    assert.equal(new Set(slugs).size, 3);
    assert.ok(slugs.every((slug) => slug && /^[a-z0-9-]+$/.test(slug)));
    assert.ok(await db.orm.public.Setting.where({ key: MCP_INSTANCES_ADOPTED }).first());
    assert.deepEqual(await adoptMcpInstances(), { instances: 0 });
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await db.orm.public.Organization.where((row) => row.id.in([orgA.id, orgB.id])).deleteAndCount();
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await restore();
    await data.cleanup();
  }
});
