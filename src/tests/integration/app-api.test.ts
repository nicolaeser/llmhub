import "./support/oidc-env";
import assert from "node:assert/strict";
import { test, afterAll, beforeAll } from "bun:test";
import db from "@/lib/db/prisma";
import { templateRoleId } from "@/lib/auth/roles";
import { ensureSystemCatalog } from "@/lib/bootstrap/system-catalog";
import { POST as signOutRoute } from "@/app/api/app/v1/auth/sign-out/route";
import { GET as budgetGet, PUT as budgetPut } from "@/app/api/app/v1/budgets/[holder]/[id]/route";
import { GET as keyGet, PATCH as keyPatch } from "@/app/api/app/v1/keys/[id]/route";
import { POST as keyPause } from "@/app/api/app/v1/keys/[id]/pause/route";
import { GET as keysGet, POST as keysPost } from "@/app/api/app/v1/keys/route";
import { GET as sessionGet } from "@/app/api/app/v1/session/route";
import { PUT as workspacePut } from "@/app/api/app/v1/session/workspace/route";
import { GET as connectGet } from "@/app/api/app/v1/connect/route";
import { DELETE as providerDelete } from "@/app/api/app/v1/providers/[id]/route";
import { POST as providerRelink } from "@/app/api/app/v1/providers/[id]/relink/route";
import { GET as companiesGet } from "@/app/api/app/v1/companies/route";
import { GET as companyGet } from "@/app/api/app/v1/companies/[id]/route";
import { GET as locateGet } from "@/app/api/app/v1/companies/locate/route";
import { POST as departmentPost } from "@/app/api/app/v1/companies/[id]/departments/route";
import { DELETE as departmentDelete, PATCH as departmentPatch } from "@/app/api/app/v1/companies/[id]/departments/[nodeId]/route";
import { POST as departmentPause } from "@/app/api/app/v1/companies/[id]/departments/[nodeId]/pause/route";
import { GET as companyGuardrails } from "@/app/api/app/v1/companies/[id]/guardrails/route";
import { GET as companyMcpGet } from "@/app/api/app/v1/companies/[id]/mcp-servers/route";
import { PUT as companyMcpPut } from "@/app/api/app/v1/companies/[id]/mcp-servers/[serverId]/route";
import { DELETE as overrideDelete, PUT as overridePut } from "@/app/api/app/v1/guardrails/overrides/[scope]/[id]/route";
import { GET as knowledgeGet } from "@/app/api/app/v1/knowledge/route";
import { DELETE as storeDelete, PATCH as storePatch } from "@/app/api/app/v1/knowledge/[id]/route";
import { GET as storeFiles } from "@/app/api/app/v1/knowledge/[id]/files/route";
import { GET as logsGet } from "@/app/api/app/v1/logs/route";
import { GET as logGet } from "@/app/api/app/v1/logs/[id]/route";
import { GET as logExport } from "@/app/api/app/v1/logs/[id]/export/route";
import { GET as logsExport } from "@/app/api/app/v1/logs/export/route";
import { GET as logSessionsGet } from "@/app/api/app/v1/log-sessions/route";
import { GET as usageGet } from "@/app/api/app/v1/usage/route";
import { GET as chargebackGet } from "@/app/api/app/v1/usage/chargeback/route";
import { seal } from "@/lib/crypto";
import { appCall as call, appSignIn as signIn } from "./support/app-api";
import { closeDatabase, uniqueName } from "./support/database";
import { enrollTotp, givePassword } from "./support/factors";
import { TestData } from "./support/fixtures";

beforeAll(ensureSystemCatalog);
afterAll(closeDatabase);

test("a company user signs in over the app API, manages own keys, and never reaches another company", async () => {
  const data = new TestData();
  try {
    const [mine, other] = await Promise.all([data.org(), data.org()]);
    const [project, otherProject] = await Promise.all([data.project(mine.id), data.project(other.id)]);
    const user = await data.user({ orgId: mine.id });
    await db.orm.public.User.where({ id: user.id }).update({ roleId: await templateRoleId("operator") });
    const password = await givePassword(user.id);
    const { secret } = await enrollTotp(user.id);
    const otherKey = await data.key({ orgId: other.id, projectId: otherProject.id });

    const token = await signIn(user.email, password, secret);
    const session = await call(sessionGet, { token });
    assert.equal(session.status, 200);
    assert.equal(session.data?.companyScoped, true);
    assert.deepEqual((session.data!.scope as { scope: unknown }).scope, {
      kind: "company",
      id: mine.id,
      alias: mine.alias,
    });

    const created = await call(keysPost, {
      method: "POST",
      token,
      body: { alias: "app-created", projectId: project.id },
    });
    assert.equal(created.status, 200);
    const key = created.data?.key as { token_id: string; key: string; org_id: string };
    assert.match(key.key, /^sk-hub-/);
    assert.equal(key.org_id, mine.id);

    const listed = await call(keysGet, { token });
    const ids = (listed.data!.keys as { token_id: string }[]).map((row) => row.token_id);
    assert.ok(ids.includes(key.token_id));
    assert.equal(ids.includes(otherKey.id), false);

    const patched = await call(keyPatch, { method: "PATCH", token, params: { id: key.token_id }, body: { rpm: 60 } });
    assert.equal(patched.status, 200);
    const view = patched.data?.key as { rpm_limit: number; key_alias: string; project_id: string };
    assert.deepEqual([view.rpm_limit, view.key_alias, view.project_id], [60, "app-created", project.id]);

    const forbidden = [
      await call(keyGet, { token, params: { id: otherKey.id } }),
      await call(keyPatch, { method: "PATCH", token, params: { id: otherKey.id }, body: { blocked: true } }),
      await call(keyPause, { method: "POST", token, params: { id: otherKey.id }, body: { hours: 1 } }),
      await call(budgetGet, { token, params: { holder: "keys", id: otherKey.id } }),
      await call(budgetPut, {
        method: "PUT",
        token,
        params: { holder: "projects", id: otherProject.id },
        body: { maxBudget: 5, budgetDuration: "monthly" },
      }),
    ];
    assert.deepEqual(
      forbidden.map((res) => [res.status, res.code]),
      Array.from({ length: forbidden.length }, () => [404, "NOT_FOUND"]),
    );
    const untouched = await db.orm.public.VirtualKey.where({ id: otherKey.id }).firstOrThrow();
    assert.equal(untouched.blocked, false);
    assert.equal(untouched.paused, false);
    assert.equal(Number((await db.orm.public.Project.where({ id: otherProject.id }).firstOrThrow()).maxBudget), 0);

    const companyWide = await call(budgetPut, {
      method: "PUT",
      token,
      params: { holder: "companies", id: mine.id },
      body: { maxBudget: 5, budgetDuration: "monthly" },
    });
    assert.deepEqual([companyWide.status, companyWide.code], [403, "PLATFORM_ONLY"]);

    const own = await call(budgetPut, {
      method: "PUT",
      token,
      params: { holder: "keys", id: key.token_id },
      body: { maxBudget: 5, budgetDuration: "monthly" },
    });
    assert.equal(own.status, 200);

    const signedOut = await call(signOutRoute, { method: "POST", token, body: {} });
    assert.equal(signedOut.status, 204);
    const after = await call(keysGet, { token });
    assert.deepEqual([after.status, after.code], [401, "UNAUTHORIZED"]);
    assert.equal((await db.orm.public.Session.where({ userId: user.id }).aggregate((a) => ({ total: a.count() }))).total, 0);
  } finally {
    await data.cleanup();
  }
});

test("the owner and platform readers switch the company view, which lives on the app session and is audited", async () => {
  const data = new TestData();
  try {
    const org = await data.org();
    const owner = await data.user({ isOwner: true });
    const platformReader = await data.user();
    const member = await data.user({ orgId: org.id });
    const viewer = await templateRoleId("viewer");
    for (const person of [platformReader, member]) {
      await db.orm.public.User.where({ id: person.id }).update({ roleId: viewer });
    }
    const tokens = [];
    for (const person of [owner, platformReader, member]) {
      const password = await givePassword(person.id);
      const { secret } = await enrollTotp(person.id);
      tokens.push(await signIn(person.email, password, secret));
    }
    const [ownerToken, platformToken, memberToken] = tokens;

    const chosen = await call(workspacePut, { method: "PUT", token: ownerToken, body: { orgId: org.id } });
    assert.equal(chosen.status, 200);
    assert.deepEqual(chosen.data?.scope, { kind: "company", id: org.id, alias: org.alias });
    const session = await call(sessionGet, { token: ownerToken });
    assert.equal(session.data?.workspaceOrgId, org.id);
    assert.equal(session.data?.companyScoped, true);
    const row = await db.orm.public.Session.where({ userId: owner.id, kind: "app" }).firstOrThrow();
    assert.equal(row.workspaceOrgId, org.id);
    assert.equal(
      (
        await db.orm.public.GatewayAuditLog.where({ actor: owner.id, action: "workspace.select", objectId: org.id }).aggregate((a) => ({
          total: a.count(),
        }))
      ).total,
      1,
    );

    const cleared = await call(workspacePut, { method: "PUT", token: ownerToken, body: { orgId: null } });
    assert.deepEqual(cleared.data?.scope, { kind: "platform" });

    const platformChosen = await call(workspacePut, { method: "PUT", token: platformToken, body: { orgId: org.id } });
    assert.equal(platformChosen.status, 200);
    assert.deepEqual(platformChosen.data?.scope, { kind: "company", id: org.id, alias: org.alias });
    const platformRow = await db.orm.public.Session.where({ userId: platformReader.id, kind: "app" }).firstOrThrow();
    assert.equal(platformRow.workspaceOrgId, org.id);

    const refused = await call(workspacePut, { method: "PUT", token: memberToken, body: { orgId: null } });
    assert.deepEqual([refused.status, refused.code], [403, "FORBIDDEN"]);
  } finally {
    await data.cleanup();
  }
});

test("an owner viewing one company never reads or changes another company through any area", async () => {
  const data = new TestData();
  const logIds: string[] = [];
  const models: string[] = [];
  let serverId = "";
  try {
    const [mine, other] = await Promise.all([data.org(), data.org()]);
    const [myTeam, otherTeam] = await Promise.all([data.team(mine.id), data.team(other.id)]);
    const owner = await data.user({ isOwner: true });
    const password = await givePassword(owner.id);
    const { secret } = await enrollTotp(owner.id);
    const token = await signIn(owner.email, password, secret);
    const chosen = await call(workspacePut, { method: "PUT", token, body: { orgId: mine.id } });
    assert.equal(chosen.status, 200);
    const notFound = (res: { status: number; code: unknown }, label: string) =>
      assert.deepEqual([res.status, res.code], [404, "NOT_FOUND"], label);

    const directory = await call(companiesGet, { token });
    assert.deepEqual(directory.data?.rows, []);
    notFound(await call(companyGet, { token, params: { id: other.id } }), "company");
    notFound(await call(locateGet, { token, search: `?kind=team&id=${otherTeam.id}` }), "locate");
    const foreignPatch = await call(departmentPatch, {
      method: "PATCH",
      token,
      params: { id: other.id, nodeId: otherTeam.id },
      body: { alias: "taken", rpm: 0, tpm: 0 },
    });
    assert.deepEqual([foreignPatch.status, foreignPatch.code], [422, "ORG_NOT_FOUND"]);
    notFound(
      await call(departmentDelete, { method: "DELETE", token, params: { id: mine.id, nodeId: otherTeam.id } }),
      "department through the wrong company path",
    );
    notFound(
      await call(departmentPause, {
        method: "POST",
        token,
        params: { id: mine.id, nodeId: otherTeam.id },
        body: { hours: 1 },
      }),
      "pause through the wrong company path",
    );
    const untouchedTeam = await db.orm.public.Team.where({ id: otherTeam.id }).firstOrThrow();
    assert.deepEqual([untouchedTeam.alias, untouchedTeam.paused], [otherTeam.alias, false]);
    const created = await call(departmentPost, {
      method: "POST",
      token,
      params: { id: mine.id },
      body: { alias: uniqueName("dept") },
    });
    assert.equal(created.status, 200);
    notFound(await call(budgetGet, { token, params: { holder: "departments", id: otherTeam.id } }), "budget");
    assert.equal((await call(budgetGet, { token, params: { holder: "departments", id: myTeam.id } })).status, 200);

    const day = new Date().toISOString().slice(0, 10);
    const [myModel, otherModel] = [uniqueName("it-usage-a"), uniqueName("it-usage-b")];
    models.push(myModel, otherModel);
    await db.orm.public.UsageDaily.createAndCount([
      { day, orgId: mine.id, model: myModel, requests: 3, cost: "0.5" },
      { day, orgId: other.id, model: otherModel, requests: 7, cost: "0.9" },
    ]);
    const usage = await call(usageGet, { token, search: `?days=2&orgId=${other.id}` });
    assert.equal(usage.status, 200);
    assert.equal(JSON.stringify(usage.data).includes(otherModel), false);
    const ownUsage = await call(usageGet, { token, search: "?days=2" });
    assert.equal(JSON.stringify(ownUsage.data).includes(myModel), true);
    assert.equal(JSON.stringify(ownUsage.data).includes(otherModel), false);
    const chargeback = await call(chargebackGet, { token, search: "?days=2" });
    assert.equal(chargeback.status, 200);
    assert.equal(chargeback.text.includes(other.alias), false);

    const [myLog, otherLog] = await Promise.all([
      db.orm.public.RequestLog.create({ orgId: mine.id, model: myModel, status: 200, sessionId: uniqueName("s") }),
      db.orm.public.RequestLog.create({ orgId: other.id, model: otherModel, status: 200, sessionId: uniqueName("s") }),
    ]);
    logIds.push(myLog.id, otherLog.id);
    const logs = await call(logsGet, { token });
    assert.equal(JSON.stringify(logs.data).includes(myLog.id), true);
    assert.equal(JSON.stringify(logs.data).includes(otherLog.id), false);
    notFound(await call(logGet, { token, params: { id: otherLog.id } }), "log detail");
    assert.equal((await call(logGet, { token, params: { id: myLog.id } })).status, 200);
    notFound(await call(logExport, { token, params: { id: otherLog.id }, search: "?format=json" }), "log export");
    const exported = await call(logsExport, { token, search: "?kind=requests&format=jsonl" });
    assert.equal(exported.status, 200);
    assert.equal(exported.text.includes(myLog.id), true);
    assert.equal(exported.text.includes(otherLog.id), false);
    const sessions = await call(logSessionsGet, { token });
    assert.equal(JSON.stringify(sessions.data).includes(otherLog.sessionId), false);
    assert.equal(JSON.stringify(sessions.data).includes(myLog.sessionId), true);

    const [myStore, otherStore] = await Promise.all(
      [mine.id, other.id].map((orgId) =>
        db.orm.public.VectorStore.create({
          id: uniqueName("vs"),
          orgId,
          name: uniqueName("kb"),
          embeddingModel: "it-embed",
        }),
      ),
    );
    const stores = await call(knowledgeGet, { token });
    assert.equal(JSON.stringify(stores.data).includes(myStore.id), true);
    assert.equal(JSON.stringify(stores.data).includes(otherStore.id), false);
    const rename = { name: "renamed", description: "", rerankModel: "", ocrModel: "", expiresAfterDays: null };
    notFound(await call(storePatch, { method: "PATCH", token, params: { id: otherStore.id }, body: rename }), "store patch");
    notFound(await call(storeDelete, { method: "DELETE", token, params: { id: otherStore.id } }), "store delete");
    notFound(await call(storeFiles, { token, params: { id: otherStore.id } }), "store files");
    assert.equal((await db.orm.public.VectorStore.where({ id: otherStore.id }).firstOrThrow()).name, otherStore.name);

    const cleared = { pii: null, injection: null, secrets: null, rules: null };
    notFound(
      await call(overridePut, { method: "PUT", token, params: { scope: "org", id: other.id }, body: cleared }),
      "override of the other company",
    );
    notFound(
      await call(overridePut, { method: "PUT", token, params: { scope: "team", id: otherTeam.id }, body: cleared }),
      "override of the other company's department",
    );
    assert.equal((await call(overridePut, { method: "PUT", token, params: { scope: "org", id: mine.id }, body: cleared })).status, 200);
    assert.equal((await call(overrideDelete, { method: "DELETE", token, params: { scope: "org", id: mine.id } })).status, 200);
    notFound(await call(companyGuardrails, { token, params: { id: other.id } }), "company guardrails");

    serverId = (
      await db.orm.public.McpServer.create({
        name: uniqueName("mcp"),
        url: "https://mcp.example.com/mcp",
        template: true,
        credentialMode: "company",
      })
    ).id;
    const myServers = await call(companyMcpGet, { token, params: { id: mine.id } });
    assert.equal(JSON.stringify(myServers.data).includes(serverId), true);
    const foreignServers = await call(companyMcpGet, { token, params: { id: other.id } });
    assert.deepEqual([foreignServers.status, foreignServers.code], [403, "FORBIDDEN"]);
    const install = await call(companyMcpPut, {
      method: "PUT",
      token,
      params: { id: other.id, serverId },
      body: { enabled: true, authType: "none" },
    });
    assert.equal(install.status >= 400 && install.status < 500, true);
    assert.equal((await db.orm.public.McpInstallation.where({ serverId, orgId: other.id }).aggregate((a) => ({ total: a.count() }))).total, 0);
  } finally {
    if (logIds.length) await db.orm.public.RequestLog.where((row) => row.id.in(logIds)).deleteAndCount();
    if (models.length) await db.orm.public.UsageDaily.where((row) => row.model.in(models)).deleteAndCount();
    if (serverId) await db.orm.public.McpServer.where({ id: serverId }).deleteAndCount();
    await data.cleanup();
  }
});

test("LLM Hub Connect: share keys stay out of the key list but are readable by id, and mirrored accounts refuse delete and relink", async () => {
  const data = new TestData();
  const cleanup: { keyId?: string; linkId?: string; providerId?: string } = {};
  try {
    const owner = await data.user({ isOwner: true });
    const password = await givePassword(owner.id);
    const { secret } = await enrollTotp(owner.id);
    const token = await signIn(owner.email, password, secret);

    const label = uniqueName("share");
    const shareKey = await db.orm.public.VirtualKey.create({
      hash: uniqueName("hash"),
      prefix: "lhc-it",
      keyAlias: `LLM Hub Connect: ${label}`,
      logContent: false,
    });
    cleanup.keyId = shareKey.id;
    await db.orm.public.ConnectShare.create({
      label,
      tokenHash: uniqueName("share-hash"),
      usageCeiling: 100,
      createdById: owner.id,
      keyId: shareKey.id,
    });
    const listed = await call(keysGet, { token });
    assert.equal(listed.status, 200);
    const listedIds = (listed.data!.keys as { token_id: string }[]).map((key) => key.token_id);
    assert.ok(!listedIds.includes(shareKey.id));
    const detail = await call(keyGet, { token, params: { id: shareKey.id } });
    assert.equal(detail.status, 200);

    const link = await db.orm.public.ConnectLink.create({
      label: uniqueName("link"),
      baseUrl: "https://hub.example.com",
      token: seal(`lhc_${"a".repeat(43)}`),
    });
    cleanup.linkId = link.id;
    const mirrored = await db.orm.public.ProviderConnection.create({
      name: uniqueName("claude"),
      kind: "claude",
      baseUrl: "",
      apiKey: "",
      connect: (connect) => connect.create({ linkId: link.id, remoteId: "remote-1", account: "o***@example.test" }),
    });
    cleanup.providerId = mirrored.id;
    const refusedDelete = await call(providerDelete, { method: "DELETE", token, params: { id: mirrored.id } });
    assert.deepEqual([refusedDelete.status, refusedDelete.code], [409, "CONNECT_ACCOUNT"]);
    const refusedRelink = await call(providerRelink, {
      method: "POST",
      token,
      params: { id: mirrored.id },
      body: { signIn: "sealed-sign-in" },
    });
    assert.deepEqual([refusedRelink.status, refusedRelink.code], [409, "CONNECT_ACCOUNT"]);
    assert.equal((await db.orm.public.ProviderConnection.where({ id: mirrored.id }).aggregate((a) => ({ total: a.count() }))).total, 1);

    const page = await call(connectGet, { token });
    assert.equal(page.status, 200);
    assert.equal(JSON.stringify(page.data).includes(link.id), true);
    const listedShare = (page.data!.shares as { label: string; budgetUsage: unknown }[]).find((share) => share.label === label);
    assert.equal(listedShare?.budgetUsage, null);
  } finally {
    if (cleanup.providerId) await db.orm.public.ProviderConnection.where({ id: cleanup.providerId }).deleteAndCount();
    if (cleanup.linkId) await db.orm.public.ConnectLink.where({ id: cleanup.linkId }).deleteAndCount();
    if (cleanup.keyId) await db.orm.public.VirtualKey.where({ id: cleanup.keyId }).deleteAndCount();
    await data.cleanup();
  }
});
