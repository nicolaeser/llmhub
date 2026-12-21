import { recordedDb } from "./support/recorded-db";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "bun:test";
import { NextRequest } from "next/server";
import type { AuthenticatedSession, Permission } from "@/types/auth";


function principal(permissions: Permission[]): AuthenticatedSession {
  return {
    error: false,
    sessionId: "session-1",
    user: { id: "user-1", username: "ops", email: "ops@example.test" } as AuthenticatedSession["user"],
    isOwner: false,
    role: null,
    permissions,
    secondFactor: "TOTP",
    ipAddress: null,
    userAgent: null,
  };
}

test("permission guards fail with the FORBIDDEN code that actions return to the console", async () => {
  const { runAsPrincipal } = await import("@/lib/auth/delegation");
  const { requirePermission } = await import("@/lib/auth/guards");
  const { runAction } = await import("@/lib/http/action-result");
  const viewer = principal(["keys:read"]);

  assert.equal(await runAsPrincipal(viewer, () => requirePermission("keys:read")), viewer);
  assert.deepEqual(
    await runAsPrincipal(viewer, () => runAction(() => requirePermission("keys:manage"))),
    { ok: false, error: "FORBIDDEN", message: "FORBIDDEN" },
  );
});

test("cookie-authenticated account routes reject cross-site requests before any lookup", async () => {
  const routes = {
    logout: (await import("@/app/internal-api/account/logout/route")).POST,
    register: (await import("@/app/internal-api/account/register/route")).POST,
    "forgot-password": (await import("@/app/internal-api/account/forgot-password/route")).POST,
    "reset-password": (await import("@/app/internal-api/account/reset-password/route")).POST,
  };
  const crossSite: Record<string, string>[] = [
    { origin: "https://evil.example" },
    { origin: "null" },
    { origin: "http://localhost:3000", "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
  ];
  for (const [name, handler] of Object.entries(routes)) {
    for (const headers of crossSite) {
      recordedDb.reset();
      const res = await handler(
        new NextRequest(`http://localhost:3000/internal-api/account/${name}`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json", cookie: "llmhub_session=abc.def" },
          body: JSON.stringify({ email: "user@example.test", password: "Sturdy-pass-8146q", token: "t".repeat(32) }),
        }),
      );
      assert.equal(res.status, 403, `${name} ${JSON.stringify(headers)}`);
      assert.equal(res.headers.get("content-type"), "application/problem+json");
      assert.equal((await res.json()).code, "FORBIDDEN");
      assert.deepEqual(recordedDb.calls, [], name);
    }
  }
});

test("the maintenance sweep purges stale sessions, sign-in records, and day-old throttle rows", async () => {
  const { runMaintenanceSweep } = await import("@/worker/jobs");
  const { SESSION_IDLE_TTL_MS } = await import("@/lib/auth/cookie");
  const now = new Date("2026-10-12T12:00:00Z");
  recordedDb.reset();

  await runMaintenanceSweep(now);

  const where = (model: string, method: string) =>
    recordedDb.called(model, method).map((call) => JSON.stringify(call.where));
  const before = (field: string, ms: number) => `{"field":"${field}","op":"lt","args":["${new Date(ms).toISOString()}"]}`;
  const at = now.getTime();
  assert.ok(where("Session", "deleteAndCount").some((clause) => clause.includes(before("lastActive", at - SESSION_IDLE_TTL_MS))));
  assert.ok(where("Session", "deleteAndCount").some((clause) => clause.includes(before("expiresAt", at))));
  assert.ok(where("LoginChallenge", "deleteAndCount").some((clause) => clause.includes(before("consumedAt", at - 3_600_000))));
  assert.ok(where("AuthCeremony", "deleteAndCount").some((clause) => clause.includes(before("expiresAt", at))));
  assert.ok(where("UserTotp", "updateAndCount").some((clause) => clause.includes(before("pendingAt", at - 24 * 3_600_000))));
  const attempts = recordedDb.called("LoginAttempt").filter((call) => call.method.startsWith("delete"));
  assert.equal(attempts.length, 1);
  assert.ok(JSON.stringify(attempts[0].where).includes(before("createdAt", at - 24 * 3_600_000)));
});

test("unknown accounts still pay for a password hash check", async () => {
  const source = await readFile(new URL("../../src/lib/auth/sign-in.ts", import.meta.url), "utf8");
  assert.match(source, /verifyPassword\(user\?\.password \?\? \(await dummyHash\), password\)/);
});
