import assert from "node:assert/strict";
import test from "node:test";
import type { SignInSession } from "@/types/providers";

(globalThis as { prisma?: unknown }).prisma = {};

function session(account: string, accountId: string): SignInSession {
  return {
    account,
    plan: "max",
    expiresAt: Date.now() + 3_600_000,
    tokens: { access: "access", refresh: "refresh", accountId, residency: "" },
  };
}

async function stored(account: string, accountId: string) {
  const { sealTokens } = await import("@/lib/gateway/upstreams/credentials");
  return {
    account,
    tokens: sealTokens({ access: "old", refresh: "old", accountId, residency: "" }),
  };
}

test("relinking accepts the same account in any letter case and with a newly known account id", async () => {
  const { sameSignInAccount } = await import("@/lib/providers/account-match");
  const login = await stored("Owner@Example.com", "acct_1");
  assert.equal(sameSignInAccount("p1", login, session("owner@example.com", "acct_1")), true);
  assert.equal(sameSignInAccount("p1", login, session("owner@example.com", "")), true);
  const unnamed = await stored("", "");
  assert.equal(sameSignInAccount("p2", unnamed, session("owner@example.com", "acct_9")), true);
  assert.equal(sameSignInAccount("p3", null, session("owner@example.com", "acct_9")), true);
});

test("relinking refuses a different email or a different account id", async () => {
  const { sameSignInAccount } = await import("@/lib/providers/account-match");
  const login = await stored("owner@example.com", "acct_1");
  assert.equal(sameSignInAccount("p1", login, session("other@example.com", "acct_1")), false);
  assert.equal(sameSignInAccount("p1", login, session("owner@example.com", "acct_2")), false);
});
