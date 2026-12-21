import "./support/oidc-env";
import assert from "node:assert/strict";
import { test, afterAll, beforeAll } from "bun:test";
import db from "@/lib/db/prisma";
import { env } from "@/lib/env";
import { ensureSystemCatalog } from "@/lib/bootstrap/system-catalog";
import { PROVIDER_AUDIT_OBJECTS } from "@/lib/gateway/request-logs/request-log-where";
import { POST as tryRoute } from "@/app/api/app/v1/api-reference/try/route";
import { DELETE as keyDelete, PATCH as keyPatch } from "@/app/api/app/v1/keys/[id]/route";
import { POST as keyRotate } from "@/app/api/app/v1/keys/[id]/rotate/route";
import { GET as logsExport } from "@/app/api/app/v1/logs/export/route";
import { GET as logsGet } from "@/app/api/app/v1/logs/route";
import { POST as playgroundChat } from "@/app/api/app/v1/playground/chat/route";
import { POST as subscriptionChat } from "@/app/api/subscription/v1/chat/completions/route";
import { appCall as call, signedInWithRole } from "./support/app-api";
import { closeDatabase, uniqueName } from "./support/database";
import { TestData } from "./support/fixtures";

beforeAll(ensureSystemCatalog);
afterAll(closeDatabase);

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("without providers:read the app's logs and log export hold no provider or Connect audit rows", async () => {
  const data = new TestData();
  const roles: string[] = [];
  const auditIds: string[] = [];
  try {
    const plain = await signedInWithRole(data, ["spend:read", "spend:read-all"], roles);
    const full = await signedInWithRole(data, ["spend:read", "spend:read-all", "providers:read"], roles);
    await settle();
    const since = new Date().toISOString();
    await settle();
    const types = [...PROVIDER_AUDIT_OBJECTS, "key"];
    for (const objectType of types) {
      const row = await db.orm.public.GatewayAuditLog.create({
        actor: "it-audit",
        action: `${objectType}.update`,
        objectType,
        objectId: uniqueName("object"),
      });
      auditIds.push(row.id);
    }
    const ownRows = (value: unknown) =>
      ((value as { audit: { id: string; objectType: string }[] }).audit ?? []).filter((row) =>
        auditIds.includes(row.id),
      );

    const limited = await call(logsGet, { token: plain.token, search: `?from=${encodeURIComponent(since)}` });
    assert.equal(limited.status, 200);
    assert.deepEqual(
      ownRows(limited.data).map((row) => row.objectType),
      ["key"],
    );
    assert.equal(limited.data?.auditTotal, 1);

    const complete = await call(logsGet, { token: full.token, search: `?from=${encodeURIComponent(since)}` });
    assert.deepEqual(
      ownRows(complete.data)
        .map((row) => row.objectType)
        .sort(),
      [...types].sort(),
    );
    assert.equal(complete.data?.auditTotal, types.length);

    const objectTypes = (text: string) =>
      text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { id: string; object_type: string })
        .filter((row) => auditIds.includes(row.id))
        .map((row) => row.object_type)
        .sort();
    const search = `?kind=audit&format=jsonl&from=${encodeURIComponent(since)}`;
    const limitedFile = await call(logsExport, { token: plain.token, search });
    assert.equal(limitedFile.status, 200);
    assert.deepEqual(objectTypes(limitedFile.text), ["key"]);
    const completeFile = await call(logsExport, { token: full.token, search });
    assert.deepEqual(objectTypes(completeFile.text), [...types].sort());
  } finally {
    if (auditIds.length) await db.orm.public.GatewayAuditLog.where((row) => row.id.in(auditIds)).deleteAndCount();
    await data.cleanup();
    if (roles.length) await db.orm.public.Role.where((row) => row.id.in(roles)).deleteAndCount();
  }
});

test("without providers:read the app's playground and API try-out never reach a subscription account", async () => {
  const data = new TestData();
  const roles: string[] = [];
  const alias = uniqueName("it-sub-only");
  const provider = await db.orm.public.ProviderConnection.create({
    name: uniqueName("claude"),
    kind: "claude",
    baseUrl: "",
    apiKey: "",
    login: (login) =>
      login.create({
        account: "it@example.test",
        plan: "pro",
        tokens: "not-a-real-token",
        expiresAt: new Date(Date.now() + 86_400_000),
        status: "active",
      }),
  });
  await db.orm.public.ModelGroup.create({
    alias,
    deployments: (deployments) => deployments.create([{ kind: "claude", model: "claude-it-model", providerId: provider.id }]),
  });
  const outbound: string[] = [];
  const realFetch = globalThis.fetch;
  const origin = new URL(env.NEXT_PUBLIC_APP_URL).origin;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(`${origin}/api/subscription/v1/chat/completions`)) {
      return subscriptionChat(new Request(url, init));
    }
    outbound.push(url);
    throw new Error("no outbound calls in this test");
  }) as typeof fetch;
  try {
    const caller = await signedInWithRole(data, ["playground:use", "keys:read"], roles);
    const body = JSON.stringify({ model: alias, messages: [{ role: "user", content: "hello" }] });

    const tried = await call(tryRoute, {
      method: "POST",
      token: caller.token,
      body: { method: "POST", path: "/api/subscription/v1/chat/completions", params: {}, body },
    });
    assert.equal(tried.status, 200);
    assert.equal(tried.data?.status, 403);
    assert.match(String(tried.data?.body), /permission_denied/);

    const chat = await call(playgroundChat, {
      method: "POST",
      token: caller.token,
      body: { model: alias, messages: [{ role: "user", content: "hello" }] },
    });
    assert.ok(chat.status >= 400 || !/claude-it-model/.test(chat.text), `playground answered ${chat.status}`);

    assert.deepEqual(outbound, []);
    assert.equal(
      (
        await db.orm.public.RequestLog.where({ providerId: provider.id })
          .where((row) => row.status.lt(400))
          .aggregate((a) => ({ total: a.count() }))
      ).total,
      0,
    );
  } finally {
    globalThis.fetch = realFetch;
    await db.orm.public.RequestLog.where({ model: alias }).deleteAndCount();
    await db.orm.public.ModelGroup.where({ alias }).deleteAndCount();
    await db.orm.public.ProviderConnection.where({ id: provider.id }).deleteAndCount();
    await data.cleanup();
    if (roles.length) await db.orm.public.Role.where((row) => row.id.in(roles)).deleteAndCount();
  }
});

test("a key that meters a Connect share refuses rotate, delete and binding over the app API, but keeps its limits editable", async () => {
  const data = new TestData();
  const roles: string[] = [];
  let keyId = "";
  try {
    const org = await data.org();
    const project = await data.project(org.id);
    const manager = await signedInWithRole(
      data,
      ["keys:read", "keys:read-all", "keys:manage", "tenancy:read", "tenancy:manage"],
      roles,
    );
    const label = uniqueName("share");
    const shareKey = await db.orm.public.VirtualKey.create({
      hash: uniqueName("hash"),
      prefix: "lhc-it",
      keyAlias: `LLM Hub Connect: ${label}`,
      logContent: false,
    });
    keyId = shareKey.id;
    await db.orm.public.ConnectShare.create({
      label,
      tokenHash: uniqueName("share-hash"),
      usageCeiling: 100,
      createdById: manager.user.id,
      keyId,
    });
    const params = { id: keyId };
    const refused = [
      await call(keyRotate, { method: "POST", token: manager.token, params, body: {} }),
      await call(keyDelete, { method: "DELETE", token: manager.token, params }),
      await call(keyPatch, { method: "PATCH", token: manager.token, params, body: { projectId: project.id } }),
    ];
    assert.deepEqual(
      refused.map((res) => [res.status, res.code]),
      refused.map(() => [409, "CONNECT_SHARE_KEY"]),
    );
    const limited = await call(keyPatch, { method: "PATCH", token: manager.token, params, body: { rpm: 10 } });
    assert.equal(limited.status, 200);
    const row = await db.orm.public.VirtualKey.where({ id: keyId }).firstOrThrow();
    assert.deepEqual([row.rpmLimit, row.projectId, row.hash], [10, null, shareKey.hash]);
  } finally {
    if (keyId) await db.orm.public.VirtualKey.where({ id: keyId }).deleteAndCount();
    await data.cleanup();
    if (roles.length) await db.orm.public.Role.where((row) => row.id.in(roles)).deleteAndCount();
  }
});
