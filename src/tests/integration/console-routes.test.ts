import assert from "node:assert/strict";
import { test, afterAll, afterEach, beforeEach } from "bun:test";
import { cookies } from "next/headers";
import db from "@/lib/db/prisma";
import { env } from "@/lib/env";
import { SESSION_COOKIE } from "@/lib/auth/cookie";
import { createSession } from "@/lib/auth/session";
import { authenticateBearer } from "@/lib/gateway/access/principal";
import { mintTryBearer } from "@/lib/gateway/access/try-bearer";
import { POST as tryRoute } from "@/app/internal-api/api-ref/try/route";
import type { Permission } from "@/types/auth";
import { closeDatabase, uniqueName } from "./support/database";
import { TestData } from "./support/fixtures";
import { setRequestHeaders } from "./support/next-request.mjs";

afterAll(closeDatabase);

const ORIGIN = new URL(env.NEXT_PUBLIC_APP_URL).origin;
const realFetch = globalThis.fetch;
let outbound: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];

beforeEach(() => {
  outbound = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    outbound.push({ url: String(input), init, body: init.body ? JSON.parse(String(init.body)) : {} });
    return new Response(
      JSON.stringify({
        id: "chatcmpl-test",
        object: "list",
        data: [],
        choices: [{ index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

async function signedIn(data: TestData, permissions: Permission[]) {
  const role = await db.orm.public.Role.create({ name: uniqueName("role"), permissions });
  const user = await data.user();
  await db.orm.public.User.where({ id: user.id }).update({ roleId: role.id });
  const { cookie } = await createSession(user.id, "TOTP", { ipAddress: null, userAgent: null });
  setRequestHeaders({});
  (await cookies()).set(SESSION_COOKIE, cookie);
  return { user, role };
}

function post(path: string, body: unknown) {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function cleanup(data: TestData, roleIds: string[], userIds: string[]) {
  await db.orm.public.RequestLog.where((row) => row.userId.in(userIds)).deleteAndCount();
  await db.orm.public.SpendEvent.where((row) => row.userId.in(userIds)).deleteAndCount();
  await db.orm.public.UsageDaily.where((row) => row.userId.in(userIds)).deleteAndCount();
  await data.cleanup();
  await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
}

test("the API reference try route needs playground access and calls only catalog gateway paths", async () => {
  const data = new TestData();
  const roles: string[] = [];
  const users: string[] = [];
  try {
    setRequestHeaders({});
    const anonymous = post("/internal-api/api-ref/try", { method: "GET", path: "/api/v1/models" });
    assert.equal((await tryRoute(anonymous)).status, 401);
    assert.equal(anonymous.bodyUsed, false);

    const viewer = await signedIn(data, ["keys:read"]);
    roles.push(viewer.role.id);
    assert.equal((await tryRoute(post("/internal-api/api-ref/try", { method: "GET", path: "/api/v1/models" }))).status, 403);

    const tester = await signedIn(data, ["playground:use"]);
    roles.push(tester.role.id);
    users.push(tester.user.id);
    for (const path of ["/internal-api/setup", "/api/mgmt/keys", "/api/v1/models/{id}"]) {
      const res = await tryRoute(post("/internal-api/api-ref/try", { method: "GET", path, params: { id: "../../internal-api" } }));
      assert.ok(res.status >= 400, path);
    }
    assert.equal(outbound.length, 0);

    const res = await tryRoute(post("/internal-api/api-ref/try", { method: "GET", path: "/api/v1/models" }));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 200);
    assert.equal(outbound.length, 1);
    const [call] = outbound;
    assert.equal(call.url, `${ORIGIN}/api/v1/models`);
    assert.equal(call.init.redirect, "manual");
    const bearer = new Headers(call.init.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
    const principal = await authenticateBearer(bearer);
    assert.equal(principal.userId, tester.user.id);
  } finally {
    await cleanup(data, roles, users);
  }
});

test("a console user without a key reaches subscription accounts only with provider access", async () => {
  const data = new TestData();
  const roles: string[] = [];
  const users: string[] = [];
  const refused = { status: 403, code: "permission_denied" };
  try {
    const tester = await signedIn(data, ["playground:use"]);
    roles.push(tester.role.id);
    users.push(tester.user.id);
    assert.equal((await authenticateBearer(mintTryBearer(tester.user.id))).userId, tester.user.id);
    await assert.rejects(authenticateBearer(mintTryBearer(tester.user.id), "subscription"), refused);

    const operator = await signedIn(data, ["playground:use", "providers:read"]);
    roles.push(operator.role.id);
    users.push(operator.user.id);
    assert.equal((await authenticateBearer(mintTryBearer(operator.user.id), "subscription")).userId, operator.user.id);

    const company = await data.org();
    await db.orm.public.User.where({ id: operator.user.id }).update({ orgId: company.id });
    assert.equal((await authenticateBearer(mintTryBearer(operator.user.id))).orgId, company.id);
    await assert.rejects(authenticateBearer(mintTryBearer(operator.user.id), "subscription"), refused);
  } finally {
    await cleanup(data, roles, users);
  }
});
