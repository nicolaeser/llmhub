import "./support/request-scope";
import "./support/mail-env";
import assert from "node:assert/strict";
import { test, afterAll, beforeAll, beforeEach } from "bun:test";
import { spyDuringTest } from "../support/test-spies";
import { NextRequest } from "next/server";
import db from "@/lib/db/prisma";
import { env } from "@/lib/env";
import { verifyPassword } from "@/lib/auth/password";
import { ensureSystemCatalog } from "@/lib/bootstrap/system-catalog";
import { digest, randomToken } from "@/lib/crypto";
import { clientBucket } from "@/lib/http/client-ip";
import { patchEnterprise } from "@/lib/settings/enterprise";
import { loginContextAction } from "@/app/account/login/_action";
import { isActionFail } from "@/lib/http/action-result";
import { POST as register } from "@/app/internal-api/account/register/route";
import { POST as forgotPassword } from "@/app/internal-api/account/forgot-password/route";
import { POST as resetPassword } from "@/app/internal-api/account/reset-password/route";
import { closeDatabase, uniqueName } from "./support/database";
import { documentationAddress, givePassword } from "./support/factors";
import { preserveSetting, TestData } from "./support/fixtures";
import { setRequestHeaders } from "./support/next-request.mjs";
import { withDeferredWork } from "./support/request-scope";

const ORIGIN = new URL(env.NEXT_PUBLIC_APP_URL).origin;
let restoreEnterprise: () => Promise<void>;

beforeAll(async () => {
  restoreEnterprise = await preserveSetting("enterprise");
  await ensureSystemCatalog();
});

afterAll(async () => {
  await restoreEnterprise();
  await closeDatabase();
});

beforeEach(() => setRequestHeaders({}));

function post(path: string, body: unknown, ip: string) {
  return new NextRequest(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify(body),
  });
}

async function problem(res: Response) {
  assert.equal(res.headers.get("content-type"), "application/problem+json");
  return (await res.json()).code as string;
}

function account() {
  const username = uniqueName("self");
  return { username, email: `${username}@example.test`, password: "Sturdy-pass-8146q" };
}

test("self-registration is off unless enabled and refuses before reading the request", async () => {
  const data = new TestData();
  const ip = documentationAddress();
  data.ownAttempts(`register:${clientBucket(ip)}`);
  try {
    await data.user();
    await db.orm.public.Setting.where({ key: "enterprise" }).update({ value: "{}" });

    const context = await loginContextAction();
    assert.ok(!isActionFail(context));
    assert.equal(context.registrationEnabled, false);

    const res = await register(post("/internal-api/account/register", { nonsense: true }, ip));
    assert.equal(res.status, 403);
    assert.equal(await problem(res), "REGISTRATION_DISABLED");
    assert.equal((await db.orm.public.LoginAttempt.where({ key: `register:${clientBucket(ip)}` }).all()).length, 0);
  } finally {
    await data.cleanup();
  }
});

test("enabled self-registration creates a viewer who must enroll a second factor", async () => {
  const data = new TestData();
  const ip = documentationAddress();
  data.ownAttempts(`register:${clientBucket(ip)}`);
  const input = account();
  try {
    await data.user();
    await patchEnterprise({ registration_enabled: true });
    setRequestHeaders({ "x-forwarded-for": ip });
    const context = await loginContextAction();
    assert.ok(!isActionFail(context));
    assert.equal(context.registrationEnabled, true);

    const weak = await register(post("/internal-api/account/register", { ...input, password: `${input.username}9` }, ip));
    assert.equal(await problem(weak), "PASSWORD_GUESSABLE");

    const res = await register(post("/internal-api/account/register", input, ip));
    assert.deepEqual(await res.json(), { redirect: "/account/login" });
    const user = await db.orm.public.User.where({ email: input.email }).include("role").firstOrThrow();
    data.ownUser(user.id);
    assert.equal(user.role?.templateKey, "viewer");
    assert.equal(user.isOwner, false);
    assert.equal((await db.orm.public.Session.where({ userId: user.id }).all()).length, 0);
    assert.equal((await db.orm.public.LoginChallenge.where({ userId: user.id, purpose: "ENROLL" }).all()).length, 1);

    const duplicate = await register(post("/internal-api/account/register", input, ip));
    assert.equal(duplicate.status, 409);
    assert.equal(await problem(duplicate), "USER_EXISTS");
  } finally {
    await data.cleanup();
  }
});

test("a client may register twenty times per hour", async () => {
  const data = new TestData();
  const ip = documentationAddress();
  data.ownAttempts(`register:${clientBucket(ip)}`);
  try {
    const existing = await data.user();
    await patchEnterprise({ registration_enabled: true });
    const clash = { ...account(), email: existing.email };
    for (let attempt = 0; attempt < 20; attempt += 1) {
      assert.equal(await problem(await register(post("/internal-api/account/register", clash, ip))), "USER_EXISTS");
    }
    const limited = await register(post("/internal-api/account/register", account(), ip));
    assert.equal(limited.status, 429);
    assert.equal(await problem(limited), "RATE_LIMITED");
  } finally {
    await data.cleanup();
  }
});

test("password reset answers the same for every address and mails from a deferred task", async () => {
  const data = new TestData();
  const ip = documentationAddress();
  const unknown = `${uniqueName("nobody")}@example.test`;
  data.ownAttempts(`reset-ip:${clientBucket(ip)}`, `reset:${digest(unknown)}`);
  try {
    const user = await data.user();
    data.ownAttempts(`reset:${digest(user.email)}`);
    const stale = await db.orm.public.PasswordResetToken.create({
      userId: user.id,
      hash: digest(randomToken()),
      expiresAt: new Date(Date.now() + 3_600_000),
    });

    const known = await withDeferredWork(() => forgotPassword(post("/internal-api/account/forgot-password", { email: user.email }, ip)));
    const missing = await withDeferredWork(() => forgotPassword(post("/internal-api/account/forgot-password", { email: unknown }, ip)));

    assert.deepEqual(await known.result.json(), { ok: true });
    assert.deepEqual(await missing.result.json(), { ok: true });
    assert.equal(known.result.status, missing.result.status);
    assert.deepEqual(
      (await db.orm.public.PasswordResetToken.where({ userId: user.id }).select("id").all()).map((row) => row.id),
      [stale.id],
    );

    const lines: string[] = [];
    const logs = spyDuringTest(console, "log").mockImplementation((line: string) => lines.push(line));
    const errors = spyDuringTest(console, "error").mockImplementation((line: string) => lines.push(line));
    for (const task of [...known.deferred, ...missing.deferred]) await task();
    logs.mockRestore();
    errors.mockRestore();

    const tokens = await db.orm.public.PasswordResetToken.where({ userId: user.id }).all();
    assert.equal(tokens.length, 1);
    assert.notEqual(tokens[0].id, stale.id);
    assert.ok(tokens[0].expiresAt.getTime() <= Date.now() + 3_600_000);
    const failure = lines.map((line) => JSON.parse(line)).find((entry) => entry.event === "auth.reset_token.mail_failed");
    assert.equal(failure?.userId, user.id);
    for (const line of lines) {
      assert.doesNotMatch(line, new RegExp(`${user.email}|${unknown}|reset-password\\?token|${tokens[0].hash}`));
    }
  } finally {
    await data.cleanup();
  }
});

test("password reset requests are limited per address and per client", async () => {
  const data = new TestData();
  const email = `${uniqueName("nobody")}@example.test`;
  const ips = [documentationAddress(), documentationAddress()];
  data.ownAttempts(...ips.map((ip) => `reset-ip:${clientBucket(ip)}`), `reset:${digest(email)}`);
  const request = (address: string, ip: string) =>
    withDeferredWork(() => forgotPassword(post("/internal-api/account/forgot-password", { email: address }, ip)));
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      assert.equal((await request(email, ips[0])).result.status, 200);
    }
    const perAddress = (await request(email, ips[0])).result;
    assert.equal(perAddress.status, 429);
    assert.equal(await problem(perAddress), "RATE_LIMITED");

    const others = Array.from({ length: 11 }, () => `${uniqueName("other")}@example.test`);
    data.ownAttempts(...others.map((other) => `reset:${digest(other)}`));
    for (const other of others.slice(0, 10)) {
      assert.equal((await request(other, ips[1])).result.status, 200);
    }
    const perClient = await request(others[10], ips[1]);
    assert.equal(perClient.result.status, 429);
    assert.deepEqual(perClient.deferred, []);
  } finally {
    await data.cleanup();
  }
});

test("a reset token works once, applies the password policy, and ends every session", async () => {
  const data = new TestData();
  const ip = documentationAddress();
  try {
    const user = await data.user();
    const current = await givePassword(user.id);
    const token = randomToken();
    await db.orm.public.PasswordResetToken.createAndCount([
      { userId: user.id, hash: digest(token), expiresAt: new Date(Date.now() + 3_600_000) },
      { userId: user.id, hash: digest(randomToken()), expiresAt: new Date(Date.now() + 3_600_000) },
    ]);
    await db.orm.public.Session.create({
      userId: user.id,
      tokenHash: uniqueName("token"),
      secondFactor: "TOTP",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const expired = randomToken();
    const other = await data.user();
    await db.orm.public.PasswordResetToken.create({ userId: other.id, hash: digest(expired), expiresAt: new Date(Date.now() - 1_000) });
    const reset = (body: unknown) => resetPassword(post("/internal-api/account/reset-password", body, ip));
    const hexName = user.username.split("-").at(-1);

    assert.equal(await problem(await reset({ token, password: `${hexName}Kx7` })), "PASSWORD_GUESSABLE");
    assert.equal(await problem(await reset({ token, password: current })), "PASSWORD_REUSED");
    assert.equal(await problem(await reset({ token: expired, password: "Another-pass-3391" })), "INVALID_TOKEN");

    const done = await reset({ token, password: "Another-pass-3391" });
    assert.deepEqual(await done.json(), { ok: true });
    const updated = await db.orm.public.User.where({ id: user.id }).firstOrThrow();
    assert.equal(await verifyPassword(updated.password, "Another-pass-3391"), true);
    assert.equal((await db.orm.public.Session.where({ userId: user.id }).all()).length, 0);
    assert.equal((await db.orm.public.PasswordResetToken.where({ userId: user.id }).all()).length, 0);
    assert.equal((await db.orm.public.UserSecurityEvent.where({ userId: user.id, action: "password.reset" }).all()).length, 1);

    assert.equal(await problem(await reset({ token, password: "Third-pass-7720x" })), "INVALID_TOKEN");
  } finally {
    await data.cleanup();
  }
});
