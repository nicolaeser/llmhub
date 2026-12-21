import assert from "node:assert/strict";
import { test } from "bun:test";
import { connectAccountStatus, connectBaseUrl, connectInvite, isConnectToken, maskedAccount, parseConnectInvite } from "@/lib/connect/protocol";
import { accessOf, accountAllowed } from "@/lib/gateway/routing/account-access";
import { ceilingReset } from "@/lib/gateway/routing/quota";
import { gatewayPath } from "@/lib/gateway/api-paths";
import { connectStateSchema } from "@/schemas/connect";
import type { Principal } from "@/types/gateway";
import type { AccountAccess, SubscriptionLimits } from "@/types/providers";

const TOKEN = `lhc_${"A".repeat(43)}`;
const NOW = Date.parse("2026-11-30T12:00:00Z");

function limits(windows: { scope?: string; usedPercent: number; resetsAt: string | null }[]): SubscriptionLimits {
  return {
    plan: "max",
    windows: windows.map((window) => ({
      scope: window.scope ?? "",
      usedPercent: window.usedPercent,
      windowSeconds: 18_000,
      resetsAt: window.resetsAt,
      limitReached: false,
    })),
    credits: null,
    resetCredits: null,
    extraUsage: null,
    fetchedAt: new Date(NOW).toISOString(),
  };
}

const ACCESS: AccountAccess = { orgId: "", teamId: "", projectId: "", memberId: "", keyId: "key-1", accountIds: [] };

test("an invite carries the hub address and the token and reads back the same", () => {
  const invite = connectInvite("https://hub.example.test/", TOKEN);
  assert.equal(invite, `https://hub.example.test/#connect=${TOKEN}`);
  assert.deepEqual(parseConnectInvite(`  ${invite}\n`), { url: "https://hub.example.test", token: TOKEN });
  assert.deepEqual(parseConnectInvite(connectInvite("http://10.0.0.5:3000/hub", TOKEN)), {
    url: "http://10.0.0.5:3000/hub",
    token: TOKEN,
  });
});

test("anything that is not a complete invite is refused", () => {
  for (const text of [
    "",
    TOKEN,
    "https://hub.example.test/",
    `https://hub.example.test/#connect=${TOKEN.slice(0, 20)}`,
    `https://hub.example.test/#connect=sk-hub-${"a".repeat(40)}`,
    `ftp://hub.example.test/#connect=${TOKEN}`,
    `https://user:secret@hub.example.test/#connect=${TOKEN}`,
    `#connect=${TOKEN}`,
  ]) {
    assert.equal(parseConnectInvite(text), null, text);
  }
});

test("connect tokens have their own shape, apart from API and management keys", () => {
  assert.equal(isConnectToken(TOKEN), true);
  assert.equal(isConnectToken(`sk-hub-${"a".repeat(64)}`), false);
  assert.equal(isConnectToken(`${TOKEN}x`), false);
  assert.equal(isConnectToken(""), false);
});

test("the connect surface maps to the logical v1 endpoint names", () => {
  assert.equal(connectBaseUrl("https://hub.example.test/"), "https://hub.example.test/api/connect/v1");
  assert.equal(gatewayPath("/api/connect/v1/messages"), "/v1/messages");
  assert.equal(gatewayPath("/api/connect/v1/chat/completions"), "/v1/chat/completions");
});

test("the other hub sees a masked account name", () => {
  assert.equal(maskedAccount("nico@example.test"), "ni***@example.test");
  assert.equal(maskedAccount("ab@example.test"), "a***@example.test");
  assert.equal(maskedAccount("x@example.test"), "x***@example.test");
  assert.equal(maskedAccount("workspace-42"), "wo***");
  assert.equal(maskedAccount("a"), "a***");
  assert.equal(maskedAccount(""), "");
});

test("an unknown account status counts as not available", () => {
  assert.equal(connectAccountStatus("active"), "active");
  assert.equal(connectAccountStatus("paused"), "paused");
  assert.equal(connectAccountStatus("something-new"), "expired");
});

test("a shared account is the only route a connected hub can take", () => {
  const shared: AccountAccess = { ...ACCESS, sharedAccountId: "acct-1" };
  const account = { id: "acct-1", kind: "claude", restricted: false, assignments: [] };
  assert.equal(accountAllowed(account, shared), true);
  assert.equal(accountAllowed({ ...account, restricted: true }, shared), true);
  assert.equal(accountAllowed({ ...account, id: "acct-2" }, shared), false);
  assert.equal(accountAllowed({ id: "api-1", kind: "anthropic", restricted: false, assignments: [] }, shared), false);
  assert.equal(accountAllowed({ id: "acct-1", kind: "anthropic", restricted: false, assignments: [] }, shared), true);
  assert.equal(accountAllowed(null, shared), false);
  assert.equal(accountAllowed({ id: "api-1", kind: "anthropic", restricted: false, assignments: [] }, ACCESS), true);
});

test("a connect principal carries its shared account into routing access", () => {
  const principal = {
    actor: "lhc-1",
    key: { token_id: "key-1", project_id: "", account_ids: [] },
    teamId: "",
    orgId: "",
    userId: "user-1",
    memberId: "",
    models: [],
    routeLimits: {},
    connect: { shareId: "share-1", accountId: "acct-1", usageCeiling: 100 },
  } as unknown as Principal;
  assert.equal(accessOf(principal)?.sharedAccountId, "acct-1");
  assert.equal(accessOf({ ...principal, connect: undefined })?.sharedAccountId, undefined);
});

test("the reserve refuses once a window that applies to the model reaches the shared part", () => {
  const reset = new Date(NOW + 3_600_000).toISOString();
  const later = new Date(NOW + 7_200_000).toISOString();
  assert.equal(ceilingReset(limits([{ usedPercent: 69, resetsAt: reset }]), "claude-opus-5-5", 70, NOW), undefined);
  assert.equal(ceilingReset(limits([{ usedPercent: 70, resetsAt: reset }]), "claude-opus-5-5", 70, NOW), Date.parse(reset));
  assert.equal(
    ceilingReset(
      limits([
        { usedPercent: 80, resetsAt: reset },
        { usedPercent: 75, resetsAt: later },
      ]),
      "claude-opus-5-5",
      70,
      NOW,
    ),
    Date.parse(later),
  );
  assert.equal(ceilingReset(limits([{ usedPercent: 99, resetsAt: reset }]), "claude-opus-5-5", 100, NOW), undefined);
  assert.equal(ceilingReset(limits([{ usedPercent: 90, resetsAt: null }]), "claude-opus-5-5", 70, NOW), null);
  assert.equal(ceilingReset(null, "claude-opus-5-5", 70, NOW), undefined);
});

test("the reserve ignores windows of other models and windows that already reset", () => {
  const reset = new Date(NOW + 3_600_000).toISOString();
  const past = new Date(NOW - 60_000).toISOString();
  assert.equal(ceilingReset(limits([{ scope: "Opus", usedPercent: 95, resetsAt: reset }]), "claude-sonnet-5-5", 70, NOW), undefined);
  assert.equal(ceilingReset(limits([{ scope: "Opus", usedPercent: 95, resetsAt: reset }]), "claude-opus-5-5", 70, NOW), Date.parse(reset));
  assert.equal(ceilingReset(limits([{ usedPercent: 95, resetsAt: past }]), "claude-opus-5-5", 70, NOW), undefined);
});

test("a state answer from another hub is validated and trimmed to known fields", () => {
  const parsed = connectStateSchema.safeParse({
    protocol: 1,
    hub: { name: "hub.example.test", version: "0.1.0" },
    share: { id: "share-1", label: "Robin", enabled: true, usageCeiling: 70 },
    accounts: [
      {
        id: "acct-1",
        kind: "claude",
        name: "Claude Max of Nico",
        account: "ni***@example.test",
        plan: "max",
        status: "active",
        limits: {
          plan: "max",
          windows: [{ scope: "", usedPercent: 40, windowSeconds: 18_000, resetsAt: null, limitReached: false }],
          fetchedAt: new Date(NOW).toISOString(),
          resetCredits: { available: 3 },
          extraUsage: { usedCents: 100, limitCents: 5000, percent: 2 },
        },
        models: [
          {
            id: "claude-sonnet-5-5",
            name: "Claude Sonnet 5.5",
            ownedBy: "anthropic",
            contextLength: 1_000_000,
            costInputPer1k: 0.003,
            costOutputPer1k: 0.015,
            priceSource: "provider",
            secret: "ignored",
          },
        ],
      },
    ],
    at: new Date(NOW).toISOString(),
  });
  assert.equal(parsed.success, true);
  const account = parsed.data?.accounts[0];
  assert.equal(parsed.data && "label" in parsed.data.share, false);
  assert.equal(account && "name" in account, false);
  assert.equal(account && "resetCredits" in (account.limits ?? {}), false);
  assert.equal(account && "extraUsage" in (account.limits ?? {}), false);
  assert.equal(account && "secret" in (account.models[0] ?? {}), false);
  for (const bad of [
    { protocol: 1 },
    { protocol: 1, hub: { name: "x", version: "1" }, share: { id: "s", label: "l", enabled: true, usageCeiling: 0 }, accounts: [], at: "" },
    {
      protocol: 1,
      hub: { name: "x", version: "1" },
      share: { id: "s", label: "l", enabled: true, usageCeiling: 100 },
      accounts: [{ id: "a" }],
      at: "",
    },
  ]) {
    assert.equal(connectStateSchema.safeParse(bad).success, false);
  }
});
