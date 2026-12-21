import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, afterAll, beforeAll } from "bun:test";
import db from "@/lib/db/prisma";
import { PERMISSIONS as P } from "@/lib/auth/permissions";
import { env } from "@/lib/env";
import { redirectAllowed } from "@/lib/mcp/oauth";
import { GET as serversGet } from "@/app/api/app/v1/mcp-servers/route";
import { GET as instancesGet, POST as instancesPost } from "@/app/api/app/v1/mcp-servers/[id]/instances/route";
import { POST as instanceProbe } from "@/app/api/app/v1/mcp-servers/[id]/instances/probe/route";
import { DELETE as instanceDelete, PATCH as instancePatch } from "@/app/api/app/v1/mcp-servers/[id]/instances/[instanceId]/route";
import { POST as instanceTest } from "@/app/api/app/v1/mcp-servers/[id]/instances/[instanceId]/test/route";
import { DELETE as instanceOAuthDelete, POST as instanceOAuthPost } from "@/app/api/app/v1/mcp-servers/[id]/instances/[instanceId]/oauth/route";
import { PUT as installationPut } from "@/app/api/app/v1/mcp-servers/[id]/installations/[companyId]/route";
import { GET as companyMcpGet } from "@/app/api/app/v1/companies/[id]/mcp-servers/route";
import { PUT as companyMcpPut } from "@/app/api/app/v1/companies/[id]/mcp-servers/[serverId]/route";
import { GET as buildsGet, POST as buildsPost } from "@/app/api/app/v1/mcp-servers/builds/route";
import { GET as buildGet } from "@/app/api/app/v1/mcp-servers/builds/[id]/route";
import { POST as buildCancel } from "@/app/api/app/v1/mcp-servers/builds/[id]/cancel/route";
import { POST as buildRetryOperations } from "@/app/api/app/v1/mcp-servers/builds/[id]/retry-operations/route";
import { POST as buildServer } from "@/app/api/app/v1/mcp-servers/builds/[id]/server/route";
import { POST as draftsPost } from "@/app/api/app/v1/mcp-servers/drafts/route";
import { appCall as call, appSignIn, type AppRoute } from "./support/app-api";
import { closeDatabase, uniqueName } from "./support/database";
import { enrollTotp, givePassword } from "./support/factors";
import { TestData } from "./support/fixtures";
import { setRequestHeaders } from "./support/next-request.mjs";
import type { Permission } from "@/types/auth";

const TOOLS = [{ name: "list_vms", title: "", description: "list", inputSchema: { type: "object" } }];

const secretOf = (label: string) => [label, "token", "4f1c9a"].join("-");

const slowDocs = createServer((_req: IncomingMessage, res: ServerResponse) => {
  setTimeout(() => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body><main><h1>Slow</h1><p>GET /slow/things lists things.</p></main></body></html>");
  }, 3_000);
});
let docsOrigin = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => slowDocs.listen(0, "127.0.0.1", resolve));
  docsOrigin = `http://127.0.0.1:${(slowDocs.address() as AddressInfo).port}`;
});

afterAll(async () => {
  slowDocs.closeAllConnections();
  await new Promise((resolve) => slowDocs.close(resolve));
  await closeDatabase();
});

function companyServer(name: string, change: Record<string, unknown> = {}) {
  return db.orm.public.McpServer.create({
    name: uniqueName(name).slice(0, 40),
    url: "http://127.0.0.1:1/mcp",
    internal: true,
    global: true,
    template: true,
    credentialMode: "company",
    tools: TOOLS,
    toolActions: { list_vms: "read" },
    refreshedAt: new Date(),
    ...change,
  });
}

async function signedIn(data: TestData, permissions: readonly Permission[] | "owner", roleIds: string[], orgId?: string) {
  const user = await data.user(permissions === "owner" ? { isOwner: true } : { orgId });
  if (permissions !== "owner") {
    const role = await db.orm.public.Role.create({ name: uniqueName("role"), permissions: [...permissions] });
    roleIds.push(role.id);
    await db.orm.public.User.where({ id: user.id }).update({ roleId: role.id });
  }
  const password = await givePassword(user.id);
  const { secret } = await enrollTotp(user.id);
  return { user, token: await appSignIn(user.email, password, secret) };
}

function instanceBody(name: string, change: Record<string, unknown> = {}) {
  return {
    name,
    baseUrl: `http://127.0.0.1:1/${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    authType: "bearer",
    secret: secretOf(name),
    ...change,
  };
}

type InstanceData = { id: string; slug: string; scope: string; orgId: string | null; endpointUrl: string; canEdit: boolean; baseUrl: string };

function instancesOf(res: { data: Record<string, unknown> | null }): InstanceData[] {
  return (res.data?.instances ?? []) as InstanceData[];
}

async function formCall(route: AppRoute, token: string, request: unknown) {
  setRequestHeaders({ "x-forwarded-for": "203.0.113.20", "user-agent": "llmhub-app/1.0.0 (ios)" });
  const form = new FormData();
  form.set("request", JSON.stringify(request));
  const res = await route(
    new Request("http://hub.local/api/app/v1/route", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "x-forwarded-for": "203.0.113.20" },
      body: form,
    }),
    { params: Promise.resolve({}) },
  );
  const json = (await res.json()) as Record<string, unknown>;
  return { res, status: res.status, code: json.code, data: (json.data ?? null) as Record<string, unknown> | null };
}

test("instances over the app API: platform and company scopes, company isolation, pinned endpoints, uniform errors", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  const server = await companyServer("pve");
  const origin = env.NEXT_PUBLIC_APP_URL.replace(/\/+$/, "");
  try {
    const [orgA, orgB] = await Promise.all([data.org(), data.org()]);
    const owner = await signedIn(data, "owner", roleIds);
    const adminA = await signedIn(data, [P.MCP_READ, P.MCP_INSTALL], roleIds, orgA.id);
    const adminB = await signedIn(data, [P.MCP_READ, P.MCP_INSTALL], roleIds, orgB.id);
    const readerA = await signedIn(data, [P.MCP_CONNECT], roleIds, orgA.id);
    const nobody = await signedIn(data, [P.SPEND_READ], roleIds, orgA.id);
    const params = { id: server.id };

    const platform = await call(instancesPost, {
      method: "POST",
      token: owner.token,
      params,
      body: { ...instanceBody("pve-01 Frankfurt"), orgId: null },
    });
    assert.equal(platform.status, 200, String(platform.code));
    const shared = platform.data?.instance as InstanceData;
    assert.deepEqual([shared.slug, shared.scope, shared.orgId], ["pve-01-frankfurt", "platform", null]);
    assert.equal(shared.endpointUrl, `${origin}/api/v1/mcp/${encodeURIComponent(server.id)}/pve-01-frankfurt`);
    assert.equal((platform.data!.test as { connected: boolean }).connected, false);
    assert.equal(JSON.stringify(platform.data).includes(secretOf("pve-01 Frankfurt")), false);

    const own = await call(instancesPost, { method: "POST", token: adminA.token, params, body: { ...instanceBody("pve-02"), orgId: orgA.id } });
    assert.equal(own.status, 200, String(own.code));
    const ownInstance = own.data?.instance as InstanceData;
    assert.deepEqual([ownInstance.scope, ownInstance.orgId], ["company", orgA.id]);

    const asPlatform = await call(instancesPost, {
      method: "POST",
      token: adminA.token,
      params,
      body: { ...instanceBody("pve-03"), orgId: null },
    });
    assert.deepEqual([asPlatform.status, asPlatform.code], [403, "FORBIDDEN"]);
    const foreign = await call(instancesPost, {
      method: "POST",
      token: adminA.token,
      params,
      body: { ...instanceBody("pve-04"), orgId: orgB.id },
    });
    assert.deepEqual([foreign.status, foreign.code], [403, "FORBIDDEN"]);
    const byReader = await call(instancesPost, {
      method: "POST",
      token: readerA.token,
      params,
      body: { ...instanceBody("pve-05"), orgId: orgA.id },
    });
    assert.deepEqual([byReader.status, byReader.code], [403, "FORBIDDEN"]);

    const taken = await call(instancesPost, {
      method: "POST",
      token: adminB.token,
      params,
      body: { ...instanceBody("pve-02"), orgId: orgB.id, slug: "pve-02" },
    });
    assert.deepEqual([taken.status, taken.code], [409, "MCP_INSTANCE_SLUG_TAKEN"]);
    const unknownField = await call(instancesPost, {
      method: "POST",
      token: adminA.token,
      params,
      body: { ...instanceBody("pve-06"), orgId: orgA.id, color: "red" },
    });
    assert.deepEqual([unknownField.status, unknownField.code], [422, "VALIDATION"]);
    const badSlug = await call(instancesPost, {
      method: "POST",
      token: adminA.token,
      params,
      body: { ...instanceBody("pve-07"), orgId: orgA.id, slug: "default" },
    });
    assert.deepEqual([badSlug.status, badSlug.code], [422, "VALIDATION"]);
    const missingServer = await call(instancesGet, { token: adminA.token, params: { id: "missing-server" } });
    assert.deepEqual([missingServer.status, missingServer.code], [404, "NOT_FOUND"]);

    const seenByA = instancesOf(await call(instancesGet, { token: adminA.token, params }));
    assert.deepEqual(seenByA.map((row) => [row.slug, row.canEdit]).sort(), [
      ["pve-01-frankfurt", false],
      ["pve-02", true],
    ]);
    assert.equal(seenByA.find((row) => row.slug === "pve-01-frankfurt")?.baseUrl, "http://127.0.0.1:1");
    const seenByB = instancesOf(await call(instancesGet, { token: adminB.token, params }));
    assert.deepEqual(
      seenByB.map((row) => row.slug),
      ["pve-01-frankfurt"],
    );
    const seenByReader = await call(instancesGet, { token: readerA.token, params });
    assert.equal(seenByReader.status, 200);
    assert.deepEqual(
      instancesOf(seenByReader)
        .map((row) => row.slug)
        .sort(),
      ["pve-01-frankfurt", "pve-02"],
    );
    assert.deepEqual((await call(instancesGet, { token: nobody.token, params })).code, "FORBIDDEN");
    const crossQuery = await call(instancesGet, { token: adminA.token, params, search: `?orgId=${orgB.id}` });
    assert.deepEqual([crossQuery.status, crossQuery.code], [403, "FORBIDDEN"]);
    const ownerForB = instancesOf(await call(instancesGet, { token: owner.token, params, search: `?orgId=${orgB.id}` }));
    assert.deepEqual(
      ownerForB.map((row) => row.slug),
      ["pve-01-frankfurt"],
    );
    assert.equal((await call(instancesGet, { token: owner.token, params, search: "?bogus=1" })).code, "INVALID_PARAMETER");

    const target = { id: server.id, instanceId: ownInstance.id };
    const patchByB = await call(instancePatch, {
      method: "PATCH",
      token: adminB.token,
      params: target,
      body: instanceBody("hijack", { slug: "hijack" }),
    });
    assert.deepEqual([patchByB.status, patchByB.code], [404, "NOT_FOUND"]);
    assert.equal((await call(instanceDelete, { method: "DELETE", token: adminB.token, params: target })).code, "NOT_FOUND");
    assert.equal((await call(instanceTest, { method: "POST", token: adminB.token, params: target, body: {} })).code, "NOT_FOUND");
    assert.equal((await call(instanceOAuthPost, { method: "POST", token: adminB.token, params: target, body: {} })).code, "NOT_FOUND");
    assert.equal(
      await db.orm.public.McpInstallation.where({ id: ownInstance.id })
        .select("name")
        .first()
        .then((row) => row?.name),
      "pve-02",
    );

    const renamed = await call(instancePatch, {
      method: "PATCH",
      token: adminA.token,
      params: target,
      body: { name: "pve-02 Berlin", slug: "pve-02-berlin", baseUrl: "http://127.0.0.1:1/b", authType: "bearer" },
    });
    assert.equal(renamed.status, 200, String(renamed.code));
    const renamedInstance = renamed.data?.instance as InstanceData;
    assert.equal(renamedInstance.slug, "pve-02-berlin");
    assert.equal(renamedInstance.endpointUrl, `${origin}/api/v1/mcp/${encodeURIComponent(server.id)}/pve-02-berlin`);
    const kept = await db.orm.public.McpInstallation.where({ id: ownInstance.id }).select("authSecret").first();
    assert.ok(kept?.authSecret);

    const tested = await call(instanceTest, { method: "POST", token: adminA.token, params: target, body: {} });
    assert.equal(tested.status, 200, String(tested.code));
    assert.deepEqual([tested.data?.instanceId, tested.data?.connected], [ownInstance.id, false]);
    const probed = await call(instanceProbe, {
      method: "POST",
      token: adminA.token,
      params,
      body: { orgId: orgA.id, draft: { authType: "none", baseUrl: "http://127.0.0.1:1/probe" } },
    });
    assert.equal(probed.status, 200, String(probed.code));
    assert.deepEqual([probed.data?.instanceId, probed.data?.connected], [null, false]);
    assert.equal((await call(instanceProbe, { method: "POST", token: adminA.token, params, body: { orgId: orgA.id } })).code, "VALIDATION");

    const notOAuth = await call(instanceOAuthPost, { method: "POST", token: adminA.token, params: target, body: {} });
    assert.deepEqual([notOAuth.status, notOAuth.code], [422, "VALIDATION"]);

    const listed = (await call(serversGet, { token: adminA.token })).data?.servers as {
      id: string;
      endpointUrl: string;
      instanceCount: { total: number };
    }[];
    const listedServer = listed.find((row) => row.id === server.id);
    assert.equal(listedServer?.endpointUrl, `${origin}/api/v1/mcp/${encodeURIComponent(server.id)}`);
    assert.equal(listedServer?.instanceCount.total, 2);

    const deleted = await call(instanceDelete, { method: "DELETE", token: adminA.token, params: target });
    assert.deepEqual([deleted.status, deleted.data?.instanceId], [200, ownInstance.id]);
    assert.equal(await db.orm.public.McpInstallation.where({ id: ownInstance.id }).first(), null);
    assert.equal((await call(instanceDelete, { method: "DELETE", token: adminA.token, params: target })).code, "NOT_FOUND");

    const audits = await db.orm.public.GatewayAuditLog.where({ objectId: server.id })
      .where((row) => row.action.like("mcp_instance.%"))
      .select("action", "afterJson", "beforeJson")
      .all();
    assert.deepEqual([...new Set(audits.map((row) => row.action))].sort(), [
      "mcp_instance.create",
      "mcp_instance.delete",
      "mcp_instance.test",
      "mcp_instance.update",
    ]);
    assert.equal(JSON.stringify(audits).includes("4f1c9a"), false);
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
    if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});

test("instance OAuth over the app API hands off to the console and disconnects only for editors", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  const server = await companyServer("oauth-pve", { authType: "oauth", oauthGrant: "authorization_code" });
  try {
    const [orgA, orgB] = await Promise.all([data.org(), data.org()]);
    const adminA = await signedIn(data, [P.MCP_READ, P.MCP_INSTALL], roleIds, orgA.id);
    const adminB = await signedIn(data, [P.MCP_READ, P.MCP_INSTALL], roleIds, orgB.id);
    const created = await call(instancesPost, {
      method: "POST",
      token: adminA.token,
      params: { id: server.id },
      body: { name: "Signed in", orgId: orgA.id, authType: "oauth" },
    });
    assert.equal(created.status, 200, String(created.code));
    const instance = created.data?.instance as InstanceData;
    const target = { id: server.id, instanceId: instance.id };

    const handoff = await call(instanceOAuthPost, { method: "POST", token: adminA.token, params: target, body: {} });
    if (redirectAllowed()) {
      assert.equal(handoff.status, 200, String(handoff.code));
      const url = new URL(String(handoff.data?.url));
      assert.equal(url.origin, new URL(env.NEXT_PUBLIC_APP_URL).origin);
      assert.equal(url.pathname, `/mcp/${encodeURIComponent(server.id)}`);
      assert.deepEqual([url.searchParams.get("tab"), url.searchParams.get("instance")], ["instances", instance.id]);
    } else {
      assert.deepEqual([handoff.status, handoff.code], [409, "MCP_OAUTH_APP_URL"]);
    }
    assert.equal((await call(instanceOAuthPost, { method: "POST", token: adminA.token, params: target, body: { url: "x" } })).status, 422);

    assert.equal((await call(instanceOAuthDelete, { method: "DELETE", token: adminB.token, params: target })).code, "NOT_FOUND");
    const disconnected = await call(instanceOAuthDelete, { method: "DELETE", token: adminA.token, params: target });
    assert.equal(disconnected.status, 200, String(disconnected.code));
    assert.equal((disconnected.data!.server as { id: string }).id, server.id);
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
    if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});

test("the old company installation endpoints keep working on the company's primary instance", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  const server = await companyServer("legacy");
  try {
    const [orgA, orgB] = await Promise.all([data.org(), data.org()]);
    const adminA = await signedIn(data, [P.MCP_READ, P.MCP_INSTALL], roleIds, orgA.id);
    const owner = await signedIn(data, "owner", roleIds);

    const installed = await call(companyMcpPut, {
      method: "PUT",
      token: adminA.token,
      params: { id: orgA.id, serverId: server.id },
      body: { enabled: true, authType: "bearer", secret: secretOf("legacy") },
    });
    assert.equal(installed.status, 200, String(installed.code));
    const installedServer = installed.data?.server as { installations: { orgId: string; hasSecret: boolean }[] };
    assert.deepEqual(
      installedServer.installations.map((row) => [row.orgId, row.hasSecret]),
      [[orgA.id, true]],
    );

    const extra = await call(instancesPost, {
      method: "POST",
      token: adminA.token,
      params: { id: server.id },
      body: { ...instanceBody("second"), orgId: orgA.id },
    });
    assert.equal(extra.status, 200, String(extra.code));

    const again = await call(installationPut, {
      method: "PUT",
      token: adminA.token,
      params: { id: server.id, companyId: orgA.id },
      body: { enabled: true, authType: "bearer", baseUrl: "http://127.0.0.1:1/primary" },
    });
    assert.equal(again.status, 200, String(again.code));
    const rows = await db.orm.public.McpInstallation.where({ serverId: server.id, orgId: orgA.id })
      .orderBy((row) => row.createdAt.asc())
      .select("id", "baseUrl", "authSecret", "slug")
      .all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.baseUrl, "http://127.0.0.1:1/primary");
    assert.ok(rows[0]?.authSecret);
    assert.equal(rows[1]?.baseUrl, "http://127.0.0.1:1/second");

    const foreign = await call(installationPut, {
      method: "PUT",
      token: adminA.token,
      params: { id: server.id, companyId: orgB.id },
      body: { enabled: true, authType: "none" },
    });
    assert.equal(foreign.status, 403);
    assert.equal(await db.orm.public.McpInstallation.where({ serverId: server.id, orgId: orgB.id }).first(), null);

    const page = await call(companyMcpGet, { token: adminA.token, params: { id: orgA.id } });
    assert.equal(page.status, 200);
    const listed = (
      page.data!.servers as { id: string; endpointUrl: string; installations: unknown[]; instanceCount: { total: number } }[]
    ).find((row) => row.id === server.id);
    assert.ok(listed?.endpointUrl.endsWith(`/api/v1/mcp/${encodeURIComponent(server.id)}`));
    assert.equal(listed?.instanceCount.total, 2);
    assert.ok(Array.isArray(listed?.installations));
    assert.equal((await call(companyMcpGet, { token: adminA.token, params: { id: orgB.id } })).code, "FORBIDDEN");

    const listedByOwner = instancesOf(await call(instancesGet, { token: owner.token, params: { id: server.id }, search: `?orgId=${orgA.id}` }));
    assert.deepEqual(
      listedByOwner.map((row) => row.scope),
      ["company", "company"],
    );
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
    if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});

test("docs builds over the app API: start, own status only, cancel, platform only, and the deprecated synchronous draft", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  try {
    const org = await data.org();
    const owner = await signedIn(data, "owner", roleIds);
    const otherOwner = await signedIn(data, "owner", roleIds);
    const companyManager = await signedIn(data, [P.MCP_READ, P.MCP_MANAGE], roleIds, org.id);

    const started = await formCall(buildsPost, owner.token, {
      template: "full",
      instruction: "Build every operation.",
      links: [{ url: `${docsOrigin}/slow/`, internal: true, crawl: true, auth: "none", name: "", secret: "" }],
    });
    assert.equal(started.status, 200, String(started.code));
    const build = started.data?.build as { id: string; status: string; crawlId: string };
    assert.equal(build.status, "waiting");

    const latest = await call(buildsGet, { token: owner.token });
    assert.equal((latest.data!.build as { id: string }).id, build.id);
    assert.equal((await call(buildsGet, { token: otherOwner.token })).status, 200);
    const status = await call(buildGet, { token: owner.token, params: { id: build.id } });
    assert.equal(status.status, 200);
    assert.ok((status.data!.build as { crawl: unknown }).crawl);
    assert.deepEqual((await call(buildGet, { token: otherOwner.token, params: { id: build.id } })).code, "NOT_FOUND");
    assert.deepEqual(
      (await call(buildCancel, { method: "POST", token: otherOwner.token, params: { id: build.id }, body: {} })).code,
      "NOT_FOUND",
    );
    const fromCompany = await call(buildGet, { token: companyManager.token, params: { id: build.id } });
    assert.deepEqual([fromCompany.status, fromCompany.code], [403, "FORBIDDEN"]);

    const cancelled = await call(buildCancel, { method: "POST", token: owner.token, params: { id: build.id }, body: {} });
    assert.equal(cancelled.status, 200, String(cancelled.code));
    assert.equal((cancelled.data!.build as { status: string }).status, "cancelled");
    const crawl = await db.orm.public.McpDocsCrawl.where({ id: build.crawlId }).select("status").first();
    assert.equal(crawl?.status, "cancelled");
    const retried = await call(buildRetryOperations, { method: "POST", token: owner.token, params: { id: build.id }, body: {} });
    assert.deepEqual([retried.status, retried.code], [422, "VALIDATION"]);
    const early = await call(buildServer, {
      method: "POST",
      token: owner.token,
      params: { id: build.id },
      body: { name: "Early", description: "", baseUrl: "https://api.example.com", internal: false, authType: "none", tools: ["list"] },
    });
    assert.deepEqual([early.status, early.code], [422, "VALIDATION"]);
    const unknown = await call(buildServer, {
      method: "POST",
      token: owner.token,
      params: { id: build.id },
      body: { tools: ["list"], color: "red" },
    });
    assert.deepEqual([unknown.status, unknown.code], [422, "VALIDATION"]);

    const empty = await formCall(buildsPost, owner.token, { template: "full", instruction: "", links: [] });
    assert.deepEqual([empty.status, empty.code], [422, "VALIDATION"]);

    const deprecated = await formCall(draftsPost, companyManager.token, { template: "full", instruction: "", links: [] });
    assert.equal(deprecated.status, 403);
    assert.equal(deprecated.res.headers.get("deprecation"), `@${Date.UTC(2026, 11, 9) / 1000}`);
    assert.equal(deprecated.res.headers.get("sunset"), "Tue, 09 Mar 2027 00:00:00 GMT");
    assert.equal(deprecated.res.headers.get("link"), '</api/app/v1/mcp-servers/builds>; rel="successor-version"');
    assert.equal(deprecated.res.headers.get("cache-control"), "no-store");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  } finally {
    await data.cleanup();
    if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});
