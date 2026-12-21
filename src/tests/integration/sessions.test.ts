import assert from "node:assert/strict";
import { test, afterAll, beforeEach } from "bun:test";
import { cookies } from "next/headers";
import { NextRequest } from "next/server";
import db from "@/lib/db/prisma";
import { env } from "@/lib/env";
import { CHALLENGE_COOKIE, SESSION_COOKIE, SESSION_ABSOLUTE_TTL_MS, SESSION_IDLE_TTL_MS, signSessionToken } from "@/lib/auth/cookie";
import { purgeAuthRecords } from "@/lib/auth/cleanup";
import { requireAuth } from "@/lib/auth/guards";
import { REQUEST_PATH_HEADER } from "@/lib/auth/return-path";
import { getSession, setSessionCookie, startSession } from "@/lib/auth/session";
import { digest, randomToken } from "@/lib/crypto";
import { GET as expiredRoute } from "@/app/internal-api/account/expired/route";
import { POST as logoutRoute } from "@/app/internal-api/account/logout/route";
import { GET as liveRoute } from "@/app/internal-api/live/route";
import { GET as usageExportRoute } from "@/app/internal-api/usage/export/route";
import { closeDatabase, uniqueName } from "./support/database";
import { TestData } from "./support/fixtures";
import { setRequestHeaders } from "./support/next-request.mjs";

afterAll(closeDatabase);
beforeEach(() => setRequestHeaders({}));

const DAY_MS = 86_400_000;

async function storedSession(userId: string, overrides: { secondFactor?: string; lastActive?: Date; expiresAt?: Date; createdAt?: Date } = {}) {
  const token = randomToken();
  const row = await db.orm.public.Session.create({
    userId,
    tokenHash: digest(token),
    secondFactor: overrides.secondFactor ?? "TOTP",
    expiresAt: overrides.expiresAt ?? new Date(Date.now() + DAY_MS),
    ...(overrides.lastActive ? { lastActive: overrides.lastActive } : {}),
    ...(overrides.createdAt ? { createdAt: overrides.createdAt } : {}),
  });
  return { row, token, cookie: await signSessionToken(token) };
}

async function presentCookie(value: string) {
  (await cookies()).set(SESSION_COOKIE, value);
}

async function sessionFor(value: string) {
  setRequestHeaders({});
  await presentCookie(value);
  return getSession();
}

test("a stored session with a second factor resolves to its user and permissions", async () => {
  const data = new TestData();
  try {
    const org = await data.org();
    const user = await data.user({ orgId: org.id });
    const role = await db.orm.public.Role.create({ name: uniqueName("role"), permissions: ["keys:read", "users:manage", "tenancy:manage"] });
    try {
      await db.orm.public.User.where({ id: user.id }).update({ roleId: role.id });
      const { row, cookie } = await storedSession(user.id, { lastActive: new Date(Date.now() - 2 * 60_000) });

      const session = await sessionFor(cookie);
      assert.equal(session.error, false);
      if (session.error) return;
      assert.equal(session.sessionId, row.id);
      assert.equal(session.user.id, user.id);
      assert.equal(session.secondFactor, "TOTP");
      assert.deepEqual(session.permissions, ["keys:read", "tenancy:manage"]);
      const touched = await db.orm.public.Session.where({ id: row.id }).firstOrThrow();
      assert.ok(touched.lastActive > row.lastActive);
    } finally {
      await db.orm.public.User.where({ id: user.id }).update({ roleId: null });
      await db.orm.public.Role.where({ id: role.id }).delete();
    }
  } finally {
    await data.cleanup();
  }
});

test("sessions without a known factor, idle or expired sessions, and blocked users are rejected", async () => {
  const data = new TestData();
  try {
    const user = await data.user();
    const now = Date.now();
    const rejected = [
      await storedSession(user.id, { secondFactor: "" }),
      await storedSession(user.id, { secondFactor: "PASSWORD" }),
      await storedSession(user.id, { lastActive: new Date(now - SESSION_IDLE_TTL_MS - 60_000) }),
      await storedSession(user.id, { expiresAt: new Date(now - 1_000) }),
    ];
    for (const { cookie } of rejected) {
      assert.equal((await sessionFor(cookie)).error, true);
    }

    const valid = await storedSession(user.id, { lastActive: new Date(now - SESSION_IDLE_TTL_MS + 60 * 60_000) });
    assert.equal((await sessionFor(valid.cookie)).error, false);
    const [token, signature] = valid.cookie.split(".");
    const forged = `${token}.${signature.slice(0, -1)}${signature.endsWith("0") ? "1" : "0"}`;
    assert.equal((await sessionFor(forged)).error, true);
    assert.equal((await sessionFor(valid.token)).error, true);
    assert.equal((await sessionFor(await signSessionToken(randomToken()))).error, true);

    await db.orm.public.User.where({ id: user.id }).update({ blocked: true });
    assert.equal((await sessionFor(valid.cookie)).error, true);
  } finally {
    await data.cleanup();
  }
});

test("starting a session revokes the session the browser already held", async () => {
  const data = new TestData();
  try {
    const user = await data.user();
    const previous = await storedSession(user.id);
    setRequestHeaders({ "x-forwarded-for": "198.51.100.20", "user-agent": "browser" });
    await presentCookie(previous.cookie);

    await startSession(user.id, "PASSKEY");

    assert.equal((await db.orm.public.Session.where({ id: previous.row.id }).all()).length, 0);
    const current = await getSession();
    assert.equal(current.error, false);
    if (current.error) return;
    assert.notEqual(current.sessionId, previous.row.id);
    assert.equal(current.secondFactor, "PASSKEY");
    assert.equal(current.ipAddress, "198.51.100.20");

    const replacement = randomToken();
    await db.orm.public.Session.create({
      userId: user.id,
      tokenHash: digest(replacement),
      secondFactor: "TOTP",
      expiresAt: new Date(Date.now() + DAY_MS),
    });
    await setSessionCookie(replacement, new Date(Date.now() + SESSION_ABSOLUTE_TTL_MS));
    assert.equal((await db.orm.public.Session.where({ id: current.sessionId }).all()).length, 0);
    assert.equal((await db.orm.public.Session.where({ tokenHash: digest(replacement) }).all()).length, 1);
  } finally {
    await data.cleanup();
  }
});

const DEEP_LINK = "/usage?tab=keys&range=7d";
const RETURN = encodeURIComponent(DEEP_LINK);

function expiredRequest(query = "") {
  return new NextRequest(`http://localhost:3000/internal-api/account/expired${query}`);
}

function landing(res: Response): string {
  const url = new URL(res.headers.get("location") ?? "");
  return `${url.pathname}${url.search}`;
}

async function guardRedirect(requested: string | null, cookie: string | null): Promise<string> {
  setRequestHeaders(requested === null ? {} : { [REQUEST_PATH_HEADER]: requested });
  if (cookie) await presentCookie(cookie);
  const thrown = await requireAuth().then(
    () => null,
    (err: unknown) => err,
  );
  return String((thrown as { digest?: unknown } | null)?.digest ?? "").split(";")[2] ?? "";
}

async function staleCookies(userId: string, data: TestData) {
  const expired = await storedSession(userId, { expiresAt: new Date(Date.now() - 1_000) });
  const idle = await storedSession(userId, { lastActive: new Date(Date.now() - SESSION_IDLE_TTL_MS - 1_000) });
  const revoked = await storedSession(userId);
  await db.orm.public.Session.where({ id: revoked.row.id }).delete();
  const removed = await data.user();
  const removedSession = await storedSession(removed.id);
  await db.orm.public.User.where({ id: removed.id }).delete();
  return {
    expired: expired.cookie,
    idle: idle.cookie,
    revoked: revoked.cookie,
    removed: removedSession.cookie,
    unknown: await signSessionToken(randomToken()),
  };
}

test("a stale session cookie goes through sign-in back to the requested page and clears only the stale cookie", async () => {
  const data = new TestData();
  try {
    const user = await data.user();
    for (const [kind, cookie] of Object.entries(await staleCookies(user.id, data))) {
      const target = await guardRedirect(DEEP_LINK, cookie);
      assert.equal(target, `/internal-api/account/expired?return=${RETURN}`, kind);
      const res = await expiredRoute(expiredRequest(target.slice(target.indexOf("?"))));
      assert.equal(landing(res), `/account/login?return=${RETURN}`, kind);
      assert.equal(res.cookies.get(SESSION_COOKIE)?.value, "", kind);
      assert.equal(res.cookies.get(SESSION_COOKIE)?.maxAge, 0, kind);
    }

    assert.equal(await guardRedirect(DEEP_LINK, null), `/account/login?return=${RETURN}`);

    const live = await storedSession(user.id);
    setRequestHeaders({});
    await presentCookie(live.cookie);
    const kept = await expiredRoute(expiredRequest(`?return=${RETURN}`));
    assert.equal(landing(kept), DEEP_LINK);
    assert.equal(kept.cookies.get(SESSION_COOKIE), undefined);
    assert.equal((await db.orm.public.Session.where({ id: live.row.id }).all()).length, 1);
  } finally {
    await data.cleanup();
  }
});

test("unsafe return addresses fall back to the start page", async () => {
  const data = new TestData();
  try {
    const user = await data.user();
    const stale = (await storedSession(user.id, { expiresAt: new Date(Date.now() - 1_000) })).cookie;
    const live = (await storedSession(user.id)).cookie;
    for (const unsafe of [
      "//evil.example",
      "/\\evil.example",
      "https://evil.example",
      "/%2F%2Fevil.example",
      "%2F%2Fevil.example",
      "/%5Cevil.example",
      "javascript:alert(1)",
      "/account/login",
    ]) {
      const query = `?return=${encodeURIComponent(unsafe)}`;
      assert.equal(await guardRedirect(unsafe, stale), "/internal-api/account/expired", unsafe);
      assert.equal(await guardRedirect(unsafe, null), "/account/login", unsafe);

      setRequestHeaders({});
      await presentCookie(stale);
      assert.equal(landing(await expiredRoute(expiredRequest(query))), "/account/login", unsafe);

      setRequestHeaders({});
      await presentCookie(live);
      assert.equal(landing(await expiredRoute(expiredRequest(query))), "/", unsafe);
    }
  } finally {
    await data.cleanup();
  }
});

test("console APIs and the live stream keep answering 401 to a stale session cookie", async () => {
  const data = new TestData();
  try {
    const user = await data.user();
    for (const cookie of Object.values(await staleCookies(user.id, data))) {
      setRequestHeaders({});
      await presentCookie(cookie);
      for (const res of [
        await liveRoute(new NextRequest("http://localhost:3000/internal-api/live")),
        await usageExportRoute(new NextRequest("http://localhost:3000/internal-api/usage/export?format=csv")),
      ]) {
        assert.equal(res.status, 401);
        assert.equal(res.headers.get("location"), null);
      }
    }
  } finally {
    await data.cleanup();
  }
});

test("logout revokes the session and drops the pending login challenge", async () => {
  const data = new TestData();
  try {
    const user = await data.user();
    const live = await storedSession(user.id);
    const challenge = randomToken();
    await db.orm.public.LoginChallenge.create({
      userId: user.id,
      tokenHash: digest(challenge),
      purpose: "VERIFY",
      expiresAt: new Date(Date.now() + 60_000),
    });
    const origin = new URL(env.NEXT_PUBLIC_APP_URL).origin;
    const request = new NextRequest(`${origin}/internal-api/account/logout`, {
      method: "POST",
      headers: {
        origin,
        cookie: `${SESSION_COOKIE}=${live.cookie}; ${CHALLENGE_COOKIE}=${challenge}`,
      },
    });

    const res = await logoutRoute(request);

    assert.equal(res.status, 303);
    assert.equal(new URL(res.headers.get("location") ?? "").pathname, "/account/login");
    assert.equal((await db.orm.public.Session.where({ id: live.row.id }).all()).length, 0);
    assert.equal((await db.orm.public.LoginChallenge.where({ userId: user.id }).all()).length, 0);
    assert.equal(res.cookies.get(SESSION_COOKIE)?.value, "");
    assert.equal(res.cookies.get(CHALLENGE_COOKIE)?.value, "");
  } finally {
    await data.cleanup();
  }
});

test("the auth cleanup purges idle and expired sessions, stale challenges, ceremonies, and enrollments", async () => {
  const data = new TestData();
  try {
    const user = await data.user();
    const pending = await data.user();
    const now = new Date();
    const at = now.getTime();
    await storedSession(user.id, { lastActive: new Date(at - SESSION_IDLE_TTL_MS - 1_000) });
    await storedSession(user.id, { expiresAt: new Date(at - 1_000) });
    const live = await storedSession(user.id);
    const challenge = (expiresAt: Date, consumedAt: Date | null = null) =>
      db.orm.public.LoginChallenge.create({ userId: user.id, tokenHash: uniqueName("challenge"), purpose: "VERIFY", expiresAt, consumedAt });
    await challenge(new Date(at - 1_000));
    await challenge(new Date(at + 60_000), new Date(at - 2 * 3_600_000));
    const openChallenge = await challenge(new Date(at + 60_000));
    const ceremony = (expiresAt: Date) =>
      db.orm.public.AuthCeremony.create({ userId: user.id, purpose: "PASSKEY_REGISTER", challenge: uniqueName("c"), expiresAt });
    await ceremony(new Date(at - 1_000));
    const openCeremony = await ceremony(new Date(at + 60_000));
    await db.orm.public.UserTotp.create({ userId: pending.id, pendingSecret: "sealed", pendingAt: new Date(at - 25 * 3_600_000) });

    await purgeAuthRecords(now);

    const sessions = await db.orm.public.Session.where({ userId: user.id }).select("id").all();
    assert.deepEqual(sessions, [{ id: live.row.id }]);
    const challenges = await db.orm.public.LoginChallenge.where({ userId: user.id }).select("id").all();
    assert.deepEqual(challenges, [{ id: openChallenge.id }]);
    const ceremonies = await db.orm.public.AuthCeremony.where({ userId: user.id }).select("id").all();
    assert.deepEqual(ceremonies, [{ id: openCeremony.id }]);
    assert.equal((await db.orm.public.UserTotp.where({ userId: pending.id }).all()).length, 0);
  } finally {
    await data.cleanup();
  }
});
