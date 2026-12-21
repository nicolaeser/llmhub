import { recordedDb, type DbCall, type DbStep } from "./support/recorded-db";
import { setRequest } from "./support/next-headers-stub";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, afterEach, beforeEach } from "bun:test";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { newTotpSecret, sealTotpSecret } from "@/lib/auth/totp";
import { stopLocalCatalogTasks } from "@/lib/gateway/catalog/catalog-tasks";
import { openTicket, sealTicket } from "@/lib/gateway/upstreams/subscription-sign-in";
import { SUB_ADD_TOKEN_PATTERN } from "@/lib/http/public-path";
import { completeSignIn, pollSignIn, publicProvider } from "@/lib/providers/connections";
import {
  completeSubAddSignIn,
  loadSubAddContributions,
  openSubAddLink,
  pollSubAddSignIn,
  removeSubAddContribution,
  renewSubAddManage,
  revokeSubAddManage,
  startSubAddSignIn,
} from "@/lib/providers/sub-add";
import { createSubAddLink, deleteSubAddLink, loadSubAddLinks } from "@/lib/providers/sub-add-links";
import { subAddRemaining, subAddStatus } from "@/lib/providers/sub-add-status";
import { newSubAddToken, subAddTokenHash, subAddUid } from "@/lib/providers/sub-add-store";
import { resetRequestWindows } from "@/lib/rate-limit/window";
import { subAddLinkInputSchema } from "@/schemas/sub-add";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import type { DeviceAuthorization } from "@/types/providers";
import { totpCode, wrongTotpCode } from "./integration/support/factors";

const DAY_MS = 24 * 60 * 60 * 1000;
const realFetch = globalThis.fetch;
let fetched: string[] = [];

type LinkFields = {
  id: string;
  label: string;
  kinds: string[];
  expiresAt: Date;
  maxAccounts: number | null;
  added: number;
  restricted: boolean;
  manageable: boolean;
  targets: { orgId: string | null; teamId: string | null; projectId: string | null; memberId: string | null; keyId: string | null }[];
};

function link(overrides: Partial<LinkFields> = {}): LinkFields {
  return {
    id: "link-1",
    label: "Friends",
    kinds: ["codex", "claude", "antigravity"],
    expiresAt: new Date(Date.now() + DAY_MS),
    maxAccounts: 1,
    added: 0,
    restricted: false,
    manageable: true,
    targets: [],
    ...overrides,
  };
}

function whereOf(call: DbCall): Record<string, unknown> {
  return call.where[0] as Record<string, unknown>;
}

function stepArg(value: unknown): Record<string, unknown> {
  return (value as { steps: DbStep[] }).steps[0]!.args[0] as Record<string, unknown>;
}

type AuditData = { actor: string; action: string; objectType: string; objectId: string; beforeJson: string; afterJson: string };

function auditRows(): AuditData[] {
  return recordedDb.called("GatewayAuditLog", "create").map((call) => call.data as AuditData);
}

function linkLookup(token: string, byHash: LinkFields | null, byId: LinkFields | null = byHash) {
  const hash = subAddTokenHash(token);
  return {
    first: (call: DbCall) => {
      const where = whereOf(call);
      if (where.tokenHash !== undefined) return where.tokenHash === hash ? byHash : null;
      return byId && where.id === byId.id ? byId : null;
    },
  };
}

function providerRecord(id: string, change: Record<string, unknown> = {}) {
  return {
    id,
    name: "Claude",
    kind: "claude",
    baseUrl: "",
    apiKey: "",
    discovered: [],
    zdr: false,
    retentionDays: null,
    region: "",
    noTraining: false,
    enabled: true,
    restricted: false,
    internal: false,
    newModels: "auto",
    login: null,
    assignments: [],
    subAdd: null,
    connect: null,
    ...change,
  };
}

function createdProviders(id: string) {
  let restricted = false;
  return {
    create: (call: DbCall) => {
      restricted = Boolean((call.data as { restricted?: boolean }).restricted);
      return { id, ...(call.data as object) };
    },
    first: () => providerRecord(id, { restricted }),
  };
}

function caller(permissions: Permission[]): AuthenticatedSession {
  return {
    error: false,
    sessionId: "",
    user: { id: "user-1", username: "operator", orgId: null } as AuthenticatedSession["user"],
    isOwner: false,
    role: null,
    permissions,
    secondFactor: "TOTP",
    ipAddress: null,
    userAgent: null,
  };
}

function codexDevice(): DeviceAuthorization {
  return {
    grant: { kind: "codex", deviceAuthId: "device-1", userCode: "ABCD-EFGH" },
    verificationUrl: "https://auth.openai.com/codex/device",
    userCode: "ABCD-EFGH",
    interval: 5,
    expiresIn: 900,
  };
}

function claudeDevice(): DeviceAuthorization {
  return {
    grant: { kind: "claude", verifier: "verifier-1", state: "state-1" },
    verificationUrl: "https://claude.ai/oauth/authorize",
    userCode: "",
    interval: 5,
    expiresIn: 600,
  };
}

function stubFetch(handler: (url: string) => Response) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    fetched.push(url);
    return handler(url);
  }) as typeof fetch;
}

function isTokenUrl(url: string): boolean {
  const parsed = new URL(url);
  return parsed.hostname === "platform.claude.com" && parsed.pathname === "/v1/oauth/token";
}

function claudeTokens(): Response {
  return Response.json({
    access_token: "sk-ant-oat-access-secret",
    refresh_token: "sk-ant-ort-refresh-secret",
    expires_in: 3600,
    account: { uuid: "acct-1", email_address: "friend@example.com" },
  });
}

let client = 0;

beforeEach(() => {
  fetched = [];
  resetRequestWindows();
  client += 1;
  setRequest({ headers: { "x-forwarded-for": `198.51.100.${client}` } });
  recordedDb.reset();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  stopLocalCatalogTasks();
});

test("link and manage tokens are 256-bit base64url values kept only as their SHA-256 digest", () => {
  const first = newSubAddToken();
  const second = newSubAddToken();
  assert.match(first.token, SUB_ADD_TOKEN_PATTERN);
  assert.equal(Buffer.from(first.token, "base64url").length, 32);
  assert.notEqual(first.token, second.token);
  assert.notEqual(first.hash, second.hash);
  assert.equal(first.hash, createHash("sha256").update(first.token).digest("hex"));
  assert.equal(subAddTokenHash(first.token), first.hash);
  assert.doesNotMatch(first.hash, new RegExp(first.token));
});

test("a link is active until it expires or reaches its account limit", () => {
  const now = Date.parse("2026-10-19T12:00:00Z");
  const base = { expiresAt: new Date(now + 1000), maxAccounts: 2, added: 1 };
  assert.equal(subAddStatus(base, now), "active");
  assert.equal(subAddStatus({ ...base, added: 2 }, now), "used_up");
  assert.equal(subAddStatus({ ...base, maxAccounts: null, added: 500 }, now), "active");
  assert.equal(subAddStatus({ ...base, expiresAt: new Date(now) }, now), "expired");
  assert.equal(subAddStatus({ ...base, expiresAt: new Date(now), added: 2 }, now), "expired");
  assert.equal(subAddRemaining(base), 1);
  assert.equal(subAddRemaining({ ...base, added: 5 }), 0);
  assert.equal(subAddRemaining({ ...base, maxAccounts: null }), null);
});

test("the link form caps expiry at 90 days and accepts an unlimited account count", () => {
  const input = { label: "Team", kinds: ["codex"], days: 7, maxAccounts: null, restricted: false, targets: [] };
  assert.equal(subAddLinkInputSchema.safeParse(input).success, true);
  assert.equal(subAddLinkInputSchema.safeParse({ ...input, days: 91 }).success, false);
  assert.equal(subAddLinkInputSchema.safeParse({ ...input, days: 0 }).success, false);
  assert.equal(subAddLinkInputSchema.safeParse({ ...input, maxAccounts: 0 }).success, false);
  assert.equal(subAddLinkInputSchema.safeParse({ ...input, label: " " }).success, false);
  assert.equal(subAddLinkInputSchema.parse(input).manageable, true);
  assert.equal(subAddLinkInputSchema.parse({ ...input, manageable: false }).manageable, false);
});

test("an open link offers only its kinds that can sign in and looks the token up by digest", async () => {
  const { token } = newSubAddToken();
  recordedDb.reset({ SubAddLink: linkLookup(token, link()) });
  const offer = await openSubAddLink({ token });
  assert.deepEqual(offer.kinds, ["codex", "claude"]);
  assert.equal(offer.label, "Friends");
  assert.equal(offer.remaining, 1);
  assert.equal(offer.manageable, true);
  const lookups = recordedDb.called("SubAddLink", "first");
  assert.deepEqual(lookups[0].where, [{ tokenHash: subAddTokenHash(token) }]);
  assert.doesNotMatch(JSON.stringify(recordedDb.calls), new RegExp(token));
});

test("unknown, expired, used-up, and malformed links all answer the same neutral code", async () => {
  const { token } = newSubAddToken();
  const cases = [null, link({ expiresAt: new Date(Date.now() - 1000) }), link({ added: 1 }), link({ kinds: ["antigravity"] })];
  for (const row of cases) {
    recordedDb.reset({ SubAddLink: linkLookup(token, row) });
    await assert.rejects(openSubAddLink({ token }), { message: "SUB_ADD_UNAVAILABLE" });
    await assert.rejects(startSubAddSignIn({ token, kind: "codex" }), { message: "SUB_ADD_UNAVAILABLE" });
  }
  recordedDb.reset();
  await assert.rejects(openSubAddLink({ token: "short" }), { message: "SUB_ADD_UNAVAILABLE" });
  assert.deepEqual(recordedDb.calls, []);
});

test("starting a sign-in seals a ticket bound to the link and refuses kinds the link does not offer", async () => {
  const { token } = newSubAddToken();
  recordedDb.reset({ SubAddLink: linkLookup(token, link({ kinds: ["claude", "antigravity"] })) });
  const started = await startSubAddSignIn({ token, kind: "claude" });
  assert.equal(started.method, "code");
  assert.notEqual(openTicket(started.ticket, subAddUid("link-1")), null);
  assert.equal(openTicket(started.ticket, "user-1"), null);
  assert.equal(openTicket(started.ticket, subAddUid("link-2")), null);
  await assert.rejects(startSubAddSignIn({ token, kind: "codex" }), { message: "SUB_ADD_UNAVAILABLE" });
  await assert.rejects(startSubAddSignIn({ token, kind: "antigravity" }), { message: "SUB_ADD_UNAVAILABLE" });
  await assert.rejects(startSubAddSignIn({ token, kind: "openai" }), { message: "SUB_ADD_UNAVAILABLE" });
});

test("console tickets and tickets of another link are rejected before any upstream call", async () => {
  const { token } = newSubAddToken();
  recordedDb.reset({ SubAddLink: linkLookup(token, link()) });
  stubFetch(() => Response.json({}));
  for (const uid of ["user-1", subAddUid("link-2")]) {
    await assert.rejects(pollSubAddSignIn({ token, ticket: sealTicket(uid, codexDevice()), interval: 5 }), {
      message: "SIGN_IN_EXPIRED",
    });
    await assert.rejects(completeSubAddSignIn({ token, ticket: sealTicket(uid, claudeDevice()), code: "code#state-1" }), {
      message: "SIGN_IN_EXPIRED",
    });
  }
  assert.deepEqual(fetched, []);
});

test("link tickets are rejected by the console sign-in", async () => {
  stubFetch(() => Response.json({}));
  const manager = caller(["providers:manage"]);
  const codexTicket = sealTicket(subAddUid("link-1"), codexDevice());
  const claudeTicket = sealTicket(subAddUid("link-1"), claudeDevice());
  await assert.rejects(
    runAsPrincipal(manager, () => pollSignIn({ ticket: codexTicket, interval: 5 })),
    {
      message: "SIGN_IN_EXPIRED",
    },
  );
  await assert.rejects(
    runAsPrincipal(manager, () => completeSignIn({ ticket: claudeTicket, code: "code#state-1" })),
    {
      message: "SIGN_IN_EXPIRED",
    },
  );
  assert.deepEqual(fetched, []);
});

test("a ticket for a kind the link no longer offers is refused", async () => {
  const { token } = newSubAddToken();
  recordedDb.reset({ SubAddLink: linkLookup(token, link({ kinds: ["claude"] })) });
  stubFetch(() => Response.json({}));
  await assert.rejects(pollSubAddSignIn({ token, ticket: sealTicket(subAddUid("link-1"), codexDevice()), interval: 5 }), {
    message: "SUB_ADD_UNAVAILABLE",
  });
  assert.deepEqual(fetched, []);
});

test("a finished sign-in adds a restricted account through the link without leaking tokens", async () => {
  const { token } = newSubAddToken();
  const targets = [{ orgId: "org-1", teamId: null, projectId: null, memberId: null, keyId: null }];
  recordedDb.reset({
    SubAddLink: linkLookup(token, link({ restricted: true, targets, maxAccounts: 2 })),
    ProviderConnection: createdProviders("provider-1"),
  });
  stubFetch((url) => (isTokenUrl(url) ? claudeTokens() : Response.json({ account: { has_claude_max: true } })));
  const done = await completeSubAddSignIn({
    token,
    ticket: sealTicket(subAddUid("link-1"), claudeDevice()),
    code: "code-1#state-1",
  });
  assert.equal(done.state, "done");
  if (done.state !== "done") return;
  assert.equal(done.outcome, "created");
  assert.equal(done.account, "friend@example.com");
  assert.ok(done.manageToken);
  assert.match(done.manageToken, SUB_ADD_TOKEN_PATTERN);

  const [created] = recordedDb.called("ProviderConnection", "create");
  const data = created.data as { kind: string; restricted: boolean; assignments: unknown; subAdd: unknown; login: unknown };
  assert.equal(data.kind, "claude");
  assert.equal(data.restricted, true);
  assert.deepEqual(stepArg(data.assignments), targets);
  assert.deepEqual(stepArg(data.subAdd), {
    linkId: "link-1",
    label: "Friends",
    manageHash: subAddTokenHash(done.manageToken),
  });
  assert.equal(stepArg(data.login).account, "friend@example.com");
  assert.doesNotMatch(String(stepArg(data.login).tokens), /secret/);
  assert.deepEqual(recordedDb.called("SubAddLink", "increment")[0].args, [{ id: "link-1" }, { added: 1 }]);
  assert.deepEqual(recordedDb.called("SubAddLink", "delete"), []);

  const [entry] = auditRows();
  assert.equal(entry.actor, "sub-add:link-1");
  assert.equal(entry.action, "provider.sub_add_added");
  assert.doesNotMatch(entry.afterJson, /secret|refresh|access_token/);
  assert.doesNotMatch(entry.afterJson, new RegExp(done.manageToken));
  assert.doesNotMatch(entry.afterJson, new RegExp(token));
});

test("the sign-in that uses up a link deletes it in the same transaction and records why", async () => {
  const { token } = newSubAddToken();
  recordedDb.reset({
    SubAddLink: linkLookup(token, link({ maxAccounts: 2, added: 1 })),
    ProviderConnection: createdProviders("provider-3"),
  });
  stubFetch((url) => (isTokenUrl(url) ? claudeTokens() : Response.json({})));
  const done = await completeSubAddSignIn({
    token,
    ticket: sealTicket(subAddUid("link-1"), claudeDevice()),
    code: "code-1#state-1",
  });
  assert.equal(done.state === "done" ? done.outcome : "", "created");
  assert.deepEqual(
    recordedDb.calls.filter((call) => call.model === "SubAddLink" && call.method !== "first").map((call) => call.method),
    ["increment", "delete"],
  );
  const [removed] = recordedDb.called("SubAddLink", "delete");
  assert.deepEqual(removed.where, [{ id: "link-1" }]);
  const audits = auditRows();
  assert.deepEqual(
    audits.map((entry) => [entry.actor, entry.action]),
    [
      ["sub-add:link-1", "provider.sub_add_added"],
      ["sub-add:link-1", "provider_sub_add.delete"],
    ],
  );
  assert.deepEqual(JSON.parse(audits[1].afterJson), { reason: "used_up" });
  assert.equal(JSON.parse(audits[1].beforeJson).added, 2);
  assert.doesNotMatch(audits[1].beforeJson, new RegExp(token));
});

test("the account limit is checked again inside the transaction that adds the account", async () => {
  const { token } = newSubAddToken();
  recordedDb.reset({ SubAddLink: linkLookup(token, link(), link({ added: 1 })) });
  stubFetch((url) => (isTokenUrl(url) ? claudeTokens() : Response.json({})));
  await assert.rejects(completeSubAddSignIn({ token, ticket: sealTicket(subAddUid("link-1"), claudeDevice()), code: "code-1#state-1" }), {
    message: "SUB_ADD_UNAVAILABLE",
  });
  assert.deepEqual(recordedDb.called("ProviderConnection", "create"), []);
  assert.deepEqual(recordedDb.called("SubAddLink", "increment"), []);
  assert.deepEqual(recordedDb.called("SubAddLink", "delete"), []);
});

function existingProvider() {
  return {
    all: () => [{ id: "provider-9", login: null }],
    update: (call: DbCall) => ({ id: whereOf(call).id, kind: "claude", ...(call.data as object) }),
    first: () => providerRecord("provider-9"),
  };
}

function connectedAccount(token: string) {
  recordedDb.reset({
    SubAddLink: linkLookup(token, link({ maxAccounts: 1, added: 0 })),
    ProviderConnection: existingProvider(),
  });
}

function isUsageUrl(url: string): boolean {
  const parsed = new URL(url);
  return parsed.hostname === "api.anthropic.com" && parsed.pathname === "/api/oauth/usage";
}

test("a verified sign-in to an already connected account renews it and hands its management to the contributor", async () => {
  const { token } = newSubAddToken();
  connectedAccount(token);
  stubFetch((url) => (isTokenUrl(url) ? claudeTokens() : Response.json({})));
  const done = await completeSubAddSignIn({
    token,
    ticket: sealTicket(subAddUid("link-1"), claudeDevice()),
    code: "code-1#state-1",
  });
  assert.equal(done.state, "done");
  if (done.state !== "done") return;
  assert.equal(done.outcome, "updated");
  assert.equal(fetched.filter(isUsageUrl).length, 1);
  assert.deepEqual(recordedDb.called("ProviderConnection", "create"), []);
  assert.deepEqual(recordedDb.called("SubAddLink", "increment"), []);
  assert.deepEqual(recordedDb.called("SubAddLink", "delete"), []);
  const [update] = recordedDb.called("ProviderConnection", "update");
  assert.deepEqual(update.where, [{ id: "provider-9" }]);
  const [login] = recordedDb.called("ProviderLogin", "upsertIncrement");
  assert.deepEqual((login.args[0] as { conflictOn: unknown }).conflictOn, { providerId: "provider-9" });
  assert.ok(done.manageToken);
  const manageHash = subAddTokenHash(done.manageToken);
  assert.deepEqual(recordedDb.called("SubAddAccount", "upsert")[0].data, {
    create: { providerId: "provider-9", linkId: null, label: "Friends", manageHash },
    update: { manageHash },
    conflictOn: { providerId: "provider-9" },
  });
});

test("a sign-in the provider rejects or cannot confirm leaves an already connected account untouched", async () => {
  const { token } = newSubAddToken();
  for (const [status, code] of [
    [401, "SUB_ADD_LOGIN_INVALID"],
    [403, "SUB_ADD_LOGIN_INVALID"],
    [503, "SUB_ADD_LOGIN_UNVERIFIED"],
  ] as const) {
    connectedAccount(token);
    stubFetch((url) => (isTokenUrl(url) ? claudeTokens() : isUsageUrl(url) ? Response.json({}, { status }) : Response.json({})));
    await assert.rejects(completeSubAddSignIn({ token, ticket: sealTicket(subAddUid("link-1"), claudeDevice()), code: "code-1#state-1" }), {
      message: code,
    });
    assert.deepEqual(recordedDb.called("ProviderConnection", "update"), []);
    assert.deepEqual(recordedDb.called("ProviderConnection", "create"), []);
    assert.deepEqual(recordedDb.called("SubAddAccount"), []);
  }
});

test("a new account is added without probing the provider again", async () => {
  const { token } = newSubAddToken();
  recordedDb.reset({
    SubAddLink: linkLookup(token, link({ maxAccounts: null })),
    ProviderConnection: createdProviders("provider-4"),
  });
  stubFetch((url) => (isTokenUrl(url) ? claudeTokens() : isUsageUrl(url) ? Response.json({}, { status: 401 }) : Response.json({})));
  const done = await completeSubAddSignIn({
    token,
    ticket: sealTicket(subAddUid("link-1"), claudeDevice()),
    code: "code-1#state-1",
  });
  assert.equal(done.state === "done" ? done.outcome : "", "created");
  assert.deepEqual(fetched.filter(isUsageUrl), []);
});

test("a used-up or expired link renews no connection", async () => {
  const { token } = newSubAddToken();
  for (const row of [link({ maxAccounts: 1, added: 1 }), link({ expiresAt: new Date(Date.now() - 1000) })]) {
    recordedDb.reset({
      SubAddLink: linkLookup(token, link(), row),
      ProviderConnection: { all: () => [{ id: "provider-9", login: null }] },
    });
    stubFetch((url) => (isTokenUrl(url) ? claudeTokens() : Response.json({})));
    await assert.rejects(completeSubAddSignIn({ token, ticket: sealTicket(subAddUid("link-1"), claudeDevice()), code: "code-1#state-1" }), {
      message: "SUB_ADD_UNAVAILABLE",
    });
    assert.deepEqual(recordedDb.called("ProviderConnection", "update"), []);
    assert.deepEqual(recordedDb.called("ProviderConnection", "create"), []);
  }
});

test("a second account joins the contributor's manage token only when that token was issued", async () => {
  const { token } = newSubAddToken();
  const issued = newSubAddToken();
  const known = new Set([issued.hash]);
  recordedDb.reset({
    SubAddLink: linkLookup(token, link({ maxAccounts: null })),
    SubAddAccount: {
      first: (call: DbCall) => (known.has(String(whereOf(call).manageHash)) ? { providerId: "provider-1" } : null),
    },
    ProviderConnection: createdProviders("provider-2"),
  });
  stubFetch((url) => (isTokenUrl(url) ? claudeTokens() : Response.json({})));
  const ticket = () => sealTicket(subAddUid("link-1"), claudeDevice());
  const joined = await completeSubAddSignIn({ token, ticket: ticket(), code: "c#state-1", manage: issued.token });
  assert.equal(joined.state === "done" ? joined.manageToken : "", issued.token);
  const invented = newSubAddToken().token;
  const fresh = await completeSubAddSignIn({ token, ticket: ticket(), code: "c#state-1", manage: invented });
  assert.equal(fresh.state, "done");
  if (fresh.state !== "done") return;
  assert.notEqual(fresh.manageToken, invented);
  assert.ok(fresh.manageToken);
  assert.match(fresh.manageToken, SUB_ADD_TOKEN_PATTERN);
});

test("an add-only link adds an account without a manage token, even when one is brought along", async () => {
  const { token } = newSubAddToken();
  const issued = newSubAddToken();
  recordedDb.reset({
    SubAddLink: linkLookup(token, link({ manageable: false, maxAccounts: null })),
    SubAddAccount: { first: () => ({ providerId: "provider-1" }) },
    ProviderConnection: createdProviders("provider-5"),
  });
  assert.equal((await openSubAddLink({ token })).manageable, false);
  stubFetch((url) => (isTokenUrl(url) ? claudeTokens() : Response.json({})));
  const done = await completeSubAddSignIn({
    token,
    ticket: sealTicket(subAddUid("link-1"), claudeDevice()),
    code: "code-1#state-1",
    manage: issued.token,
  });
  assert.equal(done.state, "done");
  if (done.state !== "done") return;
  assert.equal(done.outcome, "created");
  assert.equal(done.manageToken, null);
  const [created] = recordedDb.called("ProviderConnection", "create");
  const data = created.data as { subAdd: unknown };
  assert.deepEqual(stepArg(data.subAdd), { linkId: "link-1", label: "Friends", manageHash: null });
  assert.deepEqual(recordedDb.called("SubAddAccount", "first"), []);
});

test("a verified sign-in through an add-only link renews an account and leaves its management as it was", async () => {
  const { token } = newSubAddToken();
  recordedDb.reset({
    SubAddLink: linkLookup(token, link({ manageable: false })),
    SubAddAccount: { first: () => ({ providerId: "provider-1" }) },
    ProviderConnection: existingProvider(),
  });
  stubFetch((url) => (isTokenUrl(url) ? claudeTokens() : Response.json({})));
  const done = await completeSubAddSignIn({
    token,
    ticket: sealTicket(subAddUid("link-1"), claudeDevice()),
    code: "code-1#state-1",
    manage: newSubAddToken().token,
  });
  assert.equal(done.state, "done");
  if (done.state !== "done") return;
  assert.equal(done.outcome, "updated");
  assert.equal(done.manageToken, null);
  const [update] = recordedDb.called("ProviderConnection", "update");
  assert.deepEqual(update.where, [{ id: "provider-9" }]);
  assert.equal(recordedDb.called("ProviderLogin", "upsertIncrement").length, 1);
  assert.deepEqual(recordedDb.called("SubAddAccount"), []);
});

test("a contributor removes only accounts that belong to their manage token", async () => {
  const manage = newSubAddToken();
  const owned = new Map<string, string | null>([
    ["provider-1", "link-1"],
    ["provider-3", null],
  ]);
  recordedDb.reset({
    SubAddAccount: {
      first: (call: DbCall) => {
        const where = whereOf(call) as { providerId: string; manageHash?: string };
        if (where.manageHash !== undefined && where.manageHash !== manage.hash) return null;
        return owned.has(where.providerId) ? { linkId: owned.get(where.providerId) } : null;
      },
    },
    ProviderConnection: {
      delete: (call: DbCall) => ({ id: whereOf(call).id, name: "Claude", kind: "claude", baseUrl: "" }),
    },
    SubAddLink: { first: () => ({ added: 1 }) },
  });
  await assert.rejects(removeSubAddContribution({ manage: manage.token, providerId: "provider-2" }), {
    message: "NOT_FOUND",
  });
  await assert.rejects(removeSubAddContribution({ manage: newSubAddToken().token, providerId: "provider-1" }), {
    message: "NOT_FOUND",
  });
  assert.deepEqual(recordedDb.called("ProviderConnection", "delete"), []);

  const result = await removeSubAddContribution({ manage: manage.token, providerId: "provider-1" });
  assert.deepEqual(result.accounts, []);
  const [deleted] = recordedDb.called("ProviderConnection", "delete");
  assert.deepEqual(deleted.where, [{ id: "provider-1" }]);
  const [entry] = auditRows();
  assert.equal(entry.actor, "sub-add:link-1");
  assert.equal(entry.action, "provider.sub_add_removed");
  assert.doesNotMatch(entry.afterJson, new RegExp(manage.token));
  const listed = recordedDb.called("SubAddAccount", "all").at(-1);
  assert.deepEqual(listed?.where, [{ manageHash: manage.hash }]);
  assert.deepEqual(
    recordedDb.called("SubAddLink", "increment").map((call) => call.args),
    [[{ id: "link-1", added: 1 }, { added: -1 }]],
  );

  await removeSubAddContribution({ manage: manage.token, providerId: "provider-3" });
  assert.equal(recordedDb.called("SubAddLink", "increment").length, 1);
  assert.equal(auditRows().at(-1)?.actor, "sub-add");
});

test("the manage page lists only the accounts of its token and refuses a token without any", async () => {
  const manage = newSubAddToken();
  recordedDb.reset({
    SubAddAccount: {
      all: (call: DbCall) =>
        whereOf(call).manageHash === manage.hash
          ? [
              {
                providerId: "provider-1",
                createdAt: new Date("2026-10-19T10:00:00Z"),
                provider: { kind: "codex", enabled: true, login: { account: "a@example.com", plan: "plus", status: "active" } },
              },
            ]
          : [],
    },
  });
  const mine = await loadSubAddContributions({ manage: manage.token });
  assert.deepEqual(
    mine.accounts.map((account) => [account.providerId, account.kind, account.account, account.status]),
    [["provider-1", "codex", "a@example.com", "active"]],
  );
  await assert.rejects(loadSubAddContributions({ manage: newSubAddToken().token }), { message: "SUB_ADD_UNAVAILABLE" });
  await assert.rejects(loadSubAddContributions({ manage: "not-a-token" }), { message: "SUB_ADD_UNAVAILABLE" });
});

function managedRows(manageHash: string) {
  return {
    updateAll: (call: DbCall) =>
      whereOf(call).manageHash === manageHash
        ? [
            { providerId: "provider-1", linkId: "link-1" },
            { providerId: "provider-2", linkId: null },
          ]
        : [],
  };
}

function manageAudits() {
  return auditRows();
}

test("deactivating a manage link clears it from every account it covers and keeps the accounts", async () => {
  const manage = newSubAddToken();
  recordedDb.reset({ SubAddAccount: managedRows(manage.hash) });
  const revoked = await revokeSubAddManage({ manage: manage.token });
  assert.equal(revoked.accounts, 2);
  const [update] = recordedDb.called("SubAddAccount", "updateAll");
  assert.deepEqual(update.where, [{ manageHash: manage.hash }]);
  assert.deepEqual(update.data, { manageHash: null });
  assert.deepEqual(recordedDb.called("ProviderConnection"), []);
  assert.deepEqual(recordedDb.called("SubAddLink"), []);
  const audits = manageAudits();
  assert.deepEqual(
    audits.map((entry) => [entry.actor, entry.action, entry.objectType, entry.objectId]),
    [
      ["sub-add:link-1", "provider_sub_add.manage_revoke", "provider", "provider-1"],
      ["sub-add", "provider_sub_add.manage_revoke", "provider", "provider-2"],
    ],
  );
  for (const entry of audits) {
    assert.doesNotMatch(entry.afterJson, new RegExp(manage.token));
    assert.doesNotMatch(entry.afterJson, new RegExp(manage.hash));
  }
});

test("renewing a manage link moves its accounts to a new token that is returned once", async () => {
  const manage = newSubAddToken();
  let moved = "";
  recordedDb.reset({
    SubAddAccount: {
      updateAll: (call: DbCall) => {
        if (whereOf(call).manageHash !== manage.hash) return [];
        moved = (call.data as { manageHash: string | null }).manageHash ?? "";
        return [{ providerId: "provider-1", linkId: "link-1" }];
      },
      all: (call: DbCall) =>
        whereOf(call).manageHash === moved
          ? [
              {
                providerId: "provider-1",
                createdAt: new Date("2026-10-19T10:00:00Z"),
                provider: { kind: "claude", enabled: true, login: { account: "a@example.com", plan: "max", status: "active" } },
              },
            ]
          : [],
    },
  });
  const renewed = await renewSubAddManage({ manage: manage.token });
  assert.match(renewed.manageToken, SUB_ADD_TOKEN_PATTERN);
  assert.notEqual(renewed.manageToken, manage.token);
  assert.equal(moved, subAddTokenHash(renewed.manageToken));
  assert.deepEqual(
    renewed.accounts.map((account) => [account.providerId, account.account]),
    [["provider-1", "a@example.com"]],
  );
  const [update] = recordedDb.called("SubAddAccount", "updateAll");
  assert.deepEqual(update.where, [{ manageHash: manage.hash }]);
  const audits = manageAudits();
  assert.deepEqual(
    audits.map((entry) => [entry.actor, entry.action, entry.objectId]),
    [["sub-add:link-1", "provider_sub_add.manage_renew", "provider-1"]],
  );
  for (const value of [manage.token, manage.hash, renewed.manageToken, moved]) {
    assert.doesNotMatch(audits[0].afterJson, new RegExp(value));
  }
});

test("deactivating or renewing an unknown or malformed manage token answers the neutral code", async () => {
  const manage = newSubAddToken();
  recordedDb.reset({ SubAddAccount: managedRows(manage.hash) });
  const unknown = newSubAddToken().token;
  await assert.rejects(revokeSubAddManage({ manage: unknown }), { message: "SUB_ADD_UNAVAILABLE" });
  await assert.rejects(renewSubAddManage({ manage: unknown }), { message: "SUB_ADD_UNAVAILABLE" });
  assert.deepEqual(recordedDb.called("SubAddAccount", "all"), []);
  const attempts = recordedDb.calls.length;
  for (const raw of [{ manage: "not-a-token" }, { manage: `${manage.token}x` }, {}]) {
    await assert.rejects(revokeSubAddManage(raw), { message: "SUB_ADD_UNAVAILABLE" });
    await assert.rejects(renewSubAddManage(raw), { message: "SUB_ADD_UNAVAILABLE" });
  }
  assert.equal(recordedDb.calls.length, attempts);
  assert.deepEqual(recordedDb.called("GatewayAuditLog"), []);
});

test("manage link changes are rate limited per client", async () => {
  const manage = newSubAddToken();
  recordedDb.reset({ SubAddAccount: managedRows(manage.hash) });
  for (let call = 0; call < 10; call += 1) {
    await assert.rejects(revokeSubAddManage({ manage: newSubAddToken().token }), { message: "SUB_ADD_UNAVAILABLE" });
  }
  await assert.rejects(renewSubAddManage({ manage: manage.token }), { message: "RATE_LIMITED" });
  setRequest({ headers: { "x-forwarded-for": "192.0.2.201" } });
  assert.equal((await revokeSubAddManage({ manage: manage.token })).accounts, 2);
});

test("the console reports per contributed account whether its manage link is active", async () => {
  const account = (providerId: string, manageHash: string | null) => ({
    providerId,
    manageHash,
    createdAt: new Date("2026-10-19T10:00:00Z"),
    provider: { kind: "claude", enabled: true, login: { account: `${providerId}@example.com`, plan: "max", status: "active" } },
  });
  const activeHash = newSubAddToken().hash;
  recordedDb.reset({
    SubAddLink: {
      all: () => [
        {
          ...link({ maxAccounts: null }),
          createdAt: new Date(),
          createdById: "",
          accounts: [account("provider-1", activeHash), account("provider-2", null)],
        },
      ],
    },
  });
  const listed = await runAsPrincipal(caller(["providers:read"]), () => loadSubAddLinks());
  assert.deepEqual(
    listed.links[0].accounts.map((row) => [row.providerId, row.manageActive]),
    [
      ["provider-1", true],
      ["provider-2", false],
    ],
  );
  assert.doesNotMatch(JSON.stringify(listed), new RegExp(activeHash));
  const connection = {
    id: "provider-1",
    name: "Claude",
    kind: "claude",
    baseUrl: "",
    apiKey: "",
    discovered: [],
    zdr: false,
    retentionDays: null,
    region: "",
    noTraining: false,
    enabled: true,
    restricted: false,
    internal: false,
    newModels: "auto",
  };
  const shared = publicProvider({ ...connection, subAdd: { label: "Friends", manageHash: activeHash } });
  assert.equal(shared.manageActive, true);
  assert.doesNotMatch(JSON.stringify(shared), new RegExp(activeHash));
  assert.equal(publicProvider({ ...connection, subAdd: { label: "Friends", manageHash: null } }).manageActive, false);
  assert.equal(publicProvider({ ...connection, subAdd: null }).manageActive, false);
});

test("public link endpoints are rate limited per client", async () => {
  const { token } = newSubAddToken();
  recordedDb.reset({ SubAddLink: linkLookup(token, link()) });
  for (let call = 0; call < 60; call += 1) await openSubAddLink({ token });
  await assert.rejects(openSubAddLink({ token }), { message: "RATE_LIMITED" });
  setRequest({ headers: { "x-forwarded-for": "192.0.2.200" } });
  assert.equal((await openSubAddLink({ token })).label, "Friends");
});

function enrolledFactor() {
  const secret = newTotpSecret();
  return {
    secret,
    userTotp: {
      first: () => ({ secret: sealTotpSecret("user-1", secret), enabledAt: new Date(), lastTimeStep: null }),
      updateAndCount: () => 1,
    },
  };
}

test("creating a link stores only the token digest and returns the link once", async () => {
  const factor = enrolledFactor();
  const code = await totpCode(factor.secret);
  let stored: Record<string, unknown> | null = null;
  recordedDb.reset({
    UserTotp: factor.userTotp,
    SubAddLink: {
      create: (call: DbCall) => {
        const data = call.data as Record<string, unknown>;
        stored = {
          id: "link-9",
          label: data.label,
          kinds: data.kinds,
          maxAccounts: data.maxAccounts,
          added: 0,
          restricted: data.restricted,
          manageable: data.manageable,
          expiresAt: data.expiresAt,
          createdAt: new Date(),
          createdById: data.createdById,
          targets: [],
          accounts: [],
        };
        return stored;
      },
      first: () => stored,
    },
  });
  const created = await runAsPrincipal(caller(["providers:manage"]), () =>
    createSubAddLink({
      label: "Team",
      kinds: ["codex", "claude", "codex"],
      days: 7,
      maxAccounts: 3,
      restricted: false,
      manageable: false,
      targets: [],
      code,
    }),
  );
  assert.equal(recordedDb.called("UserTotp", "updateAndCount").length, 1);
  const token = created.url.split("/providers/sub-add/")[1];
  assert.match(token, SUB_ADD_TOKEN_PATTERN);
  const [insert] = recordedDb.called("SubAddLink", "create");
  const data = insert.data as Record<string, unknown>;
  assert.equal(data.tokenHash, subAddTokenHash(token));
  assert.deepEqual(data.kinds, ["codex", "claude"]);
  assert.equal(data.createdById, "user-1");
  assert.doesNotMatch(JSON.stringify(recordedDb.calls), new RegExp(token));
  assert.equal(data.manageable, false);
  assert.equal(created.link.maxAccounts, 3);
  assert.equal(created.link.manageable, false);
  const [entry] = auditRows();
  assert.equal(entry.action, "provider_sub_add.create");
  assert.equal(JSON.parse(entry.afterJson).manageable, false);
});

test("creating a link needs a fresh second factor and checks the input before spending the code", async () => {
  const factor = enrolledFactor();
  recordedDb.reset({ UserTotp: factor.userTotp });
  const manager = caller(["providers:manage"]);
  const input = { label: "Team", kinds: ["codex"], days: 7, maxAccounts: 1, restricted: false, targets: [] };
  const valid = await totpCode(factor.secret);
  const wrong = await wrongTotpCode(factor.secret);
  await assert.rejects(
    runAsPrincipal(manager, () => createSubAddLink(input)),
    { message: "VALIDATION" },
  );
  await assert.rejects(
    runAsPrincipal(manager, () => createSubAddLink({ ...input, restricted: true, targets: [{ scope: "org", id: "missing" }], code: valid })),
    { message: "NOT_FOUND" },
  );
  assert.deepEqual(recordedDb.called("UserTotp"), []);
  await assert.rejects(
    runAsPrincipal(manager, () => createSubAddLink({ ...input, code: wrong })),
    {
      message: "INVALID_SECOND_FACTOR",
    },
  );
  assert.deepEqual(recordedDb.called("SubAddLink", "create"), []);
});

test("link management needs providers:manage and validates kinds, expiry, and targets", async () => {
  const input = { label: "Team", kinds: ["codex"], days: 7, maxAccounts: 1, restricted: false, targets: [], code: "123456" };
  await assert.rejects(
    runAsPrincipal(caller(["providers:read"]), () => createSubAddLink(input)),
    {
      message: "FORBIDDEN",
    },
  );
  await assert.rejects(
    runAsPrincipal(caller(["providers:read"]), () => deleteSubAddLink("link-1")),
    {
      message: "FORBIDDEN",
    },
  );
  const manager = caller(["providers:manage"]);
  await assert.rejects(
    runAsPrincipal(manager, () => createSubAddLink({ ...input, kinds: ["openai"] })),
    {
      message: "UNKNOWN_PROVIDER_KIND",
    },
  );
  await assert.rejects(
    runAsPrincipal(manager, () => createSubAddLink({ ...input, days: 120 })),
    {
      message: "VALIDATION",
    },
  );
  await assert.rejects(
    runAsPrincipal(manager, () => createSubAddLink({ ...input, restricted: true, targets: [{ scope: "org", id: "missing" }] })),
    { message: "NOT_FOUND" },
  );
  assert.deepEqual(recordedDb.called("SubAddLink", "create"), []);
});

test("revoking a link deletes it once and writes one audit row with the reason", async () => {
  let stored: Record<string, unknown> | null = {
    id: "link-1",
    label: "Friends",
    kinds: ["codex"],
    maxAccounts: 1,
    added: 0,
    restricted: false,
    expiresAt: new Date(Date.now() + DAY_MS),
    createdAt: new Date(),
    createdById: "user-1",
    targets: [],
    accounts: [],
  };
  recordedDb.reset({
    SubAddLink: {
      first: () => (stored ? { ...stored } : null),
      deleteAndCount: () => {
        const count = stored ? 1 : 0;
        stored = null;
        return count;
      },
    },
  });
  const manager = caller(["providers:manage"]);
  assert.deepEqual(await runAsPrincipal(manager, () => deleteSubAddLink("link-1")), { id: "link-1" });
  await assert.rejects(
    runAsPrincipal(manager, () => deleteSubAddLink("link-1")),
    { message: "NOT_FOUND" },
  );
  assert.equal(recordedDb.called("SubAddLink", "deleteAndCount").length, 1);
  const audits = auditRows();
  assert.equal(audits.length, 1);
  const entry = audits[0];
  assert.equal(entry.action, "provider_sub_add.delete");
  assert.equal(JSON.parse(entry.beforeJson).label, "Friends");
  assert.deepEqual(JSON.parse(entry.afterJson), { reason: "revoked" });
});
