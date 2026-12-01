import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, beforeEach, test } from "node:test";
import prisma from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { deleteConnectLink, joinConnectLink, loadConnectPage } from "@/lib/connect/links";
import {
  CONNECT_MODELS_GAP_MS,
  CONNECT_REVOKED_RETRY_MS,
  syncConnectLink,
  syncDueConnectLinks,
} from "@/lib/connect/link-sync";
import { connectBaseUrl, connectInvite, parseConnectInvite } from "@/lib/connect/protocol";
import { CONNECT_LATE_WRITES_MS, purgeLateShareActivity, purgeShareActivity } from "@/lib/connect/share-purge";
import { createConnectShare, deleteConnectShare, renewConnectShareToken, updateConnectShare } from "@/lib/connect/shares";
import { digest, randomToken, seal } from "@/lib/crypto";
import { forgetConnectShares } from "@/lib/gateway/access/connect-gate";
import { isRouterError } from "@/lib/gateway/core";
import { acquireLock, releaseLock } from "@/lib/gateway/catalog/catalog-state";
import { stopLocalCatalogTasks } from "@/lib/gateway/catalog/catalog-tasks";
import { connectClaimRoute, connectStateRoute } from "@/lib/gateway/endpoints/connect-routes";
import { acquireGroup, loadGroup } from "@/lib/gateway/routing/runtime";
import { forgetConnectLink, hubName } from "@/lib/gateway/upstreams/connect";
import { claimConnectInvite, readConnectState } from "@/lib/connect/link-client";
import { loadKeyDetailPage, pauseKey, revokeKey, rotateKey, updateKey } from "@/lib/keys/manage";
import { loginData } from "@/lib/gateway/upstreams/credentials";
import { readLimitSnapshots } from "@/lib/gateway/upstreams/limit-store";
import { deleteProvider, loadProviders, relinkProvider, updateProvider } from "@/lib/providers/connections";
import type { SignInSession } from "@/types/providers";
import { closeDatabase, createUser, ownerSession, uniqueName } from "./support/database";
import { enrollTotp, totpCode } from "./support/factors";

const MODEL = "claude-it-sonnet";
const UNROUTED = "claude-it-unrouted";

let server: Server | null = null;
let catalogLock: string | null = null;

beforeEach(async () => {
  catalogLock = await acquireLock();
});

afterEach(async () => {
  stopLocalCatalogTasks();
  if (catalogLock) await releaseLock(catalogLock);
});

after(async () => {
  stopLocalCatalogTasks();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await closeDatabase();
});

function session(account: string): SignInSession {
  return {
    tokens: { access: `access-${account}`, refresh: `refresh-${account}`, accountId: `id-${account}`, residency: "" },
    expiresAt: Date.now() + 3_600_000,
    account,
    plan: "max",
  };
}

function discovered(id: string) {
  return {
    id,
    name: id,
    ownedBy: "anthropic",
    contextLength: 200_000,
    costInputPer1k: 0.003,
    costOutputPer1k: 0.015,
    priceSource: "provider",
  };
}

async function hostUrl(): Promise<string> {
  if (!server) {
    server = createServer((req, res) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
      const route = req.method === "POST" && req.url === "/api/connect/v1/claim" ? connectClaimRoute : connectStateRoute;
      void route(new Request(`http://127.0.0.1${req.url ?? "/"}`, { method: req.method ?? "GET", headers })).then(async (answer) => {
        res.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/json" });
        res.end(await answer.text());
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  }
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function hostAccount(usedPercent = 20) {
  const account = `${uniqueName("owner")}@example.test`;
  const provider = await prisma.providerConnection.create({
    data: {
      name: uniqueName("claude"),
      kind: "claude",
      baseUrl: "",
      apiKey: "",
      discovered: [discovered(MODEL), discovered(UNROUTED)],
      login: { create: loginData(session(account)) },
      limitSnapshot: {
        create: {
          fetchedAt: new Date(),
          checkedAt: new Date(),
          limits: {
            plan: "max",
            windows: [
              { scope: "", usedPercent, windowSeconds: 18_000, resetsAt: new Date(Date.now() + 3_600_000).toISOString(), limitReached: false },
            ],
            credits: null,
            resetCredits: null,
            extraUsage: null,
            fetchedAt: new Date().toISOString(),
          },
        },
      },
    },
  });
  const alias = uniqueName("alias");
  await prisma.modelGroup.create({
    data: { alias, deployments: { create: [{ kind: "claude", model: MODEL, providerId: provider.id }] } },
  });
  return { provider, alias, account };
}

function connectToken(): string {
  return `lhc_${randomBytes(32).toString("base64url")}`;
}

async function shareOf(providerIds: string[], usageCeiling = 100, claimed = true) {
  const owner = await createUser();
  const invite = connectToken();
  const token = connectToken();
  const share = await prisma.connectShare.create({
    data: {
      label: uniqueName("share"),
      tokenHash: digest(invite),
      ...(claimed ? { secretHash: digest(token), claimedAt: new Date(), confirmedAt: new Date() } : {}),
      usageCeiling,
      createdById: owner.id,
      key: { create: { hash: digest(randomToken()), prefix: "lhc-it", keyAlias: "connect it", logContent: false } },
      accounts: { create: providerIds.map((providerId) => ({ providerId })) },
    },
  });
  forgetConnectShares();
  return { share, token, invite, owner };
}

async function linkTo(token: string) {
  return prisma.connectLink.create({
    data: { label: uniqueName("link"), baseUrl: await hostUrl(), token: seal(token), internal: true },
  });
}

async function mirrored(linkId: string) {
  return prisma.connectAccount.findMany({
    where: { linkId },
    include: { provider: { include: { limitSnapshot: true } } },
  });
}

async function cleanup(input: { links?: string[]; providers?: string[]; aliases?: string[]; keys?: string[]; users?: string[] }) {
  stopLocalCatalogTasks();
  const accounts = await prisma.connectAccount.findMany({ where: { linkId: { in: input.links ?? [] } }, select: { providerId: true } });
  await prisma.modelGroup.deleteMany({ where: { alias: { in: input.aliases ?? [] } } });
  await prisma.providerConnection.deleteMany({
    where: { id: { in: [...(input.providers ?? []), ...accounts.map((row) => row.providerId)] } },
  });
  await prisma.connectLink.deleteMany({ where: { id: { in: input.links ?? [] } } });
  await prisma.virtualKey.deleteMany({ where: { id: { in: input.keys ?? [] } } });
  await prisma.user.deleteMany({ where: { id: { in: input.users ?? [] } } });
  for (const link of input.links ?? []) forgetConnectLink(link);
  forgetConnectShares();
}

test("a sync mirrors every shared account with its routed models and limits, and follows later changes", async () => {
  const first = await hostAccount(20);
  const second = await hostAccount(45);
  const { share, token, owner } = await shareOf([first.provider.id, second.provider.id], 50);
  const link = await linkTo(token);
  try {
    const result = await syncConnectLink(link.id, "test");
    assert.deepEqual([result?.status, result?.added, result?.removed], ["active", 2, 0]);
    const rows = await mirrored(link.id);
    assert.deepEqual(rows.map((row) => row.remoteId).sort(), [first.provider.id, second.provider.id].sort());
    const mine = rows.find((row) => row.remoteId === first.provider.id)!;
    assert.equal(mine.provider.kind, "claude");
    assert.equal(mine.provider.baseUrl, connectBaseUrl(link.baseUrl));
    assert.equal(mine.provider.apiKey, "");
    assert.equal(mine.status, "active");
    assert.equal(mine.account.includes("***@example.test"), true);
    assert.equal(mine.account.includes(first.account), false);
    assert.deepEqual(
      (mine.provider.discovered as { id: string }[]).map((model) => model.id),
      [MODEL],
    );
    const windows = (mine.provider.limitSnapshot?.limits as { windows: { usedPercent: number }[] }).windows;
    assert.deepEqual(
      windows.map((window) => window.usedPercent),
      [40],
    );
    assert.equal(await prisma.providerLogin.count({ where: { providerId: mine.providerId } }), 0);

    const listed = await readLimitSnapshots([mine.providerId]);
    assert.deepEqual(
      listed.map((item) => item.limits?.windows[0]?.usedPercent),
      [40],
    );

    const stored = await prisma.connectLink.findUnique({ where: { id: link.id } });
    assert.deepEqual([stored?.status, stored?.usageCeiling, stored?.hostPaused], ["active", 50, false]);

    const version = mine.provider.limitSnapshot?.version;
    await syncConnectLink(link.id, "test");
    const again = (await mirrored(link.id)).find((row) => row.remoteId === first.provider.id)!;
    assert.equal(again.provider.limitSnapshot?.version, version);

    const extra = await prisma.deployment.create({
      data: { groupAlias: first.alias, kind: "claude", model: UNROUTED, providerId: first.provider.id },
    });
    const modelsOf = async () =>
      ((await prisma.providerConnection.findUnique({ where: { id: mine.providerId } }))?.discovered as { id: string }[]).map(
        (model) => model.id,
      );
    const settle = () =>
      prisma.providerConnection.update({
        where: { id: mine.providerId },
        data: { updatedAt: new Date(Date.now() - CONNECT_MODELS_GAP_MS - 1_000) },
      });
    await syncConnectLink(link.id, "test");
    assert.deepEqual(await modelsOf(), [MODEL]);
    await settle();
    await syncConnectLink(link.id, "test");
    assert.deepEqual((await modelsOf()).sort(), [MODEL, UNROUTED].sort());
    const guestAlias = uniqueName("mirror");
    await prisma.modelGroup.create({
      data: { alias: guestAlias, deployments: { create: [{ kind: "claude", model: UNROUTED, providerId: mine.providerId }] } },
    });
    await prisma.deployment.delete({ where: { id: extra.id } });
    await settle();
    await syncConnectLink(link.id, "test");
    assert.deepEqual(await modelsOf(), [MODEL]);
    assert.equal(await prisma.deployment.count({ where: { providerId: mine.providerId, model: UNROUTED } }), 0);
    await prisma.modelGroup.deleteMany({ where: { alias: guestAlias } });

    await prisma.connectShareAccount.deleteMany({ where: { shareId: share.id, providerId: second.provider.id } });
    await prisma.connectShare.update({ where: { id: share.id }, data: { enabled: false } });
    forgetConnectShares();
    const changed = await syncConnectLink(link.id, "test");
    assert.deepEqual([changed?.added, changed?.removed], [0, 1]);
    const left = await mirrored(link.id);
    assert.deepEqual(
      left.map((row) => [row.remoteId, row.status]),
      [[first.provider.id, "paused"]],
    );
    assert.equal((await prisma.connectLink.findUnique({ where: { id: link.id } }))?.hostPaused, true);
    assert.deepEqual(await readLimitSnapshots([mine.providerId]), []);
  } finally {
    await cleanup({
      links: [link.id],
      providers: [first.provider.id, second.provider.id],
      aliases: [first.alias, second.alias],
      keys: [share.keyId],
      users: [owner.id],
    });
  }
});

test("a mirrored account routes like a signed-in account and stops when the share ends", async () => {
  const host = await hostAccount();
  const { share, token, owner } = await shareOf([host.provider.id]);
  const link = await linkTo(token);
  const alias = uniqueName("guest-alias");
  try {
    await syncConnectLink(link.id, "test");
    const [row] = await mirrored(link.id);
    await prisma.modelGroup.create({
      data: { alias, deployments: { create: [{ kind: "claude", model: MODEL, providerId: row!.providerId }] } },
    });
    const group = await loadGroup(alias);
    assert.deepEqual(group.mapped[0]?.provider?.connect, { linkId: link.id, remoteId: host.provider.id, status: "active" });
    const acquired = await acquireGroup(group, undefined, () => true);
    acquired.release();
    assert.equal(acquired.dep.provider_id, row!.providerId);

    await prisma.virtualKey.update({ where: { id: share.keyId }, data: { blocked: true } });
    forgetConnectShares();
    const revoked = await syncConnectLink(link.id, "test");
    assert.deepEqual([revoked?.status, revoked?.failure], ["revoked", "CONNECT_REJECTED"]);
    assert.deepEqual(
      (await mirrored(link.id)).map((account) => account.status),
      ["expired"],
    );
    assert.equal(await syncDueConnectLinks(Date.now()), 0);
    assert.equal(await syncDueConnectLinks(Date.now() + CONNECT_REVOKED_RETRY_MS + 1_000), 0);
    await prisma.virtualKey.update({ where: { id: share.keyId }, data: { blocked: false } });
    forgetConnectShares();
    await prisma.connectLink.update({ where: { id: link.id }, data: { checkedAt: new Date(Date.now() - CONNECT_REVOKED_RETRY_MS - 1_000) } });
    assert.equal(await syncDueConnectLinks(Date.now()), 1);
    assert.deepEqual(
      (await mirrored(link.id)).map((account) => account.status),
      ["active"],
    );
    const back = await acquireGroup(await loadGroup(alias), undefined, () => true);
    back.release();
    await prisma.virtualKey.delete({ where: { id: share.keyId } });
    forgetConnectShares();
    await syncConnectLink(link.id, "test");
    await assert.rejects(
      async () => acquireGroup(await loadGroup(alias), undefined, () => true),
      (err: unknown) => isRouterError(err, "withheld"),
    );
  } finally {
    await cleanup({ links: [link.id], providers: [host.provider.id], aliases: [host.alias, alias], keys: [share.keyId], users: [owner.id] });
  }
});

test("the console shows mirrored accounts as shared, keeps their address, and leaves the sign-in to the owner", async () => {
  const host = await hostAccount();
  const { share, token, owner } = await shareOf([host.provider.id]);
  const link = await linkTo(token);
  const admin = await ownerSession();
  try {
    await syncConnectLink(link.id, "test");
    const [row] = await mirrored(link.id);
    const view = (await runAsPrincipal(admin, () => loadProviders())).connected.find((item) => item.id === row!.providerId);
    assert.deepEqual(view?.connect, { linkId: link.id, label: link.label, status: "active" });
    assert.equal(view?.signIn?.status, "active");
    assert.equal(view?.signIn?.account.includes("***"), true);

    const saved = await runAsPrincipal(admin, () =>
      updateProvider({ id: row!.providerId, name: "Shared by a friend", baseUrl: "https://api.anthropic.com", apiKey: "", enabled: false }),
    );
    assert.equal(saved.provider.name, "Shared by a friend");
    assert.equal(saved.provider.enabled, false);
    assert.equal(saved.provider.baseUrl, connectBaseUrl(link.baseUrl));
    await assert.rejects(
      runAsPrincipal(admin, () => relinkProvider({ id: row!.providerId, signIn: "anything" })),
      /CONNECT_ACCOUNT/,
    );
    await assert.rejects(
      runAsPrincipal(admin, () => updateProvider({ id: row!.providerId, name: "", baseUrl: "", apiKey: "", signIn: "anything" })),
      /CONNECT_ACCOUNT/,
    );

    const page = await runAsPrincipal(admin, () => loadConnectPage());
    const listed = page.links.find((item) => item.id === link.id);
    assert.deepEqual(
      listed?.accounts.map((account) => [account.remoteId, account.kind, account.enabled]),
      [[host.provider.id, "claude", false]],
    );
    assert.equal(page.shareable.some((account) => account.providerId === row!.providerId), false);
    assert.equal(page.shareable.some((account) => account.providerId === host.provider.id), true);
    assert.equal(page.shares.find((item) => item.id === share.id)?.accounts[0]?.account, host.account);
    assert.equal(JSON.stringify(page).includes(token), false);

    await assert.rejects(runAsPrincipal(admin, () => deleteProvider(row!.providerId)), /CONNECT_ACCOUNT/);
    assert.equal(await prisma.providerConnection.count({ where: { id: row!.providerId } }), 1);

    const removed = await runAsPrincipal(admin, () => deleteConnectLink(link.id));
    assert.deepEqual(removed.removed, [row!.providerId]);
    assert.equal(await prisma.providerConnection.count({ where: { id: row!.providerId } }), 0);
    assert.equal(await prisma.connectLink.count({ where: { id: link.id } }), 0);
    assert.equal(await prisma.providerConnection.count({ where: { id: host.provider.id } }), 1);
  } finally {
    await cleanup({
      links: [link.id],
      providers: [host.provider.id],
      aliases: [host.alias],
      keys: [share.keyId],
      users: [owner.id, admin.user.id],
    });
  }
});

test("shares are edited, audited, and removed with their metering key", async () => {
  const first = await hostAccount();
  const second = await hostAccount();
  const { share, owner } = await shareOf([first.provider.id]);
  const admin = await ownerSession();
  try {
    const saved = await runAsPrincipal(admin, () =>
      updateConnectShare({
        id: share.id,
        label: "Robin",
        accountIds: [second.provider.id],
        usageCeiling: 70,
        enabled: false,
      }),
    );
    assert.deepEqual([saved.label, saved.enabled, saved.usageCeiling], ["Robin", false, 70]);
    assert.deepEqual(
      saved.accounts.map((account) => account.providerId),
      [second.provider.id],
    );
    assert.equal((await prisma.virtualKey.findUnique({ where: { id: share.keyId } }))?.keyAlias, "LLM Hub Connect: Robin");
    const audit = await prisma.gatewayAuditLog.findFirst({ where: { objectId: share.id, action: "connect_share.update" } });
    assert.deepEqual(JSON.parse(audit!.afterJson), {
      label: "Robin",
      enabled: false,
      usageCeiling: 70,
      keyId: share.keyId,
      accounts: [second.provider.id],
    });

    const detail = await runAsPrincipal(admin, () => loadKeyDetailPage(share.keyId));
    assert.deepEqual([detail.key.token_id, detail.key.user_id, detail.key.log_content], [share.keyId, "", false]);

    const secret = (await prisma.virtualKey.findUnique({ where: { id: share.keyId }, select: { hash: true } }))?.hash;
    await assert.rejects(runAsPrincipal(admin, () => rotateKey(share.keyId)), /CONNECT_SHARE_KEY/);
    await assert.rejects(runAsPrincipal(admin, () => revokeKey(share.keyId)), /CONNECT_SHARE_KEY/);
    await assert.rejects(
      runAsPrincipal(admin, () => updateKey({ id: share.keyId, alias: "Robin", memberId: "someone", blocked: false })),
      /CONNECT_SHARE_KEY/,
    );
    const stored = await prisma.virtualKey.findUnique({ where: { id: share.keyId }, select: { hash: true, memberId: true } });
    assert.deepEqual([stored?.hash, stored?.memberId], [secret, null]);
    assert.equal(await prisma.connectShare.count({ where: { id: share.id } }), 1);
    const limited = await runAsPrincipal(admin, () =>
      updateKey({ id: share.keyId, alias: "LLM Hub Connect: Robin", rpm: 30, logContent: false, blocked: false }),
    );
    assert.deepEqual([limited.key.rpm_limit, limited.key.user_id], [30, ""]);
    assert.equal((await runAsPrincipal(admin, () => pauseKey({ id: share.keyId, hours: 1 }))).key.paused, true);

    await assert.rejects(
      runAsPrincipal(admin, () =>
        updateConnectShare({ id: share.id, label: "Robin", accountIds: ["missing"], usageCeiling: 70, enabled: true }),
      ),
      /ACCOUNT_NOT_FOUND/,
    );
    await assert.rejects(
      runAsPrincipal(admin, () => createConnectShare({ label: "Robin", accountIds: [first.provider.id], usageCeiling: 100, code: "000000" })),
    );
    assert.equal(await prisma.connectShare.count({ where: { createdById: admin.user.id } }), 0);

    await runAsPrincipal(admin, () => deleteConnectShare(share.id));
    assert.equal(await prisma.connectShare.count({ where: { id: share.id } }), 0);
    assert.equal(await prisma.virtualKey.count({ where: { id: share.keyId } }), 0);
  } finally {
    await cleanup({
      providers: [first.provider.id, second.provider.id],
      aliases: [first.alias, second.alias],
      keys: [share.keyId],
      users: [owner.id, admin.user.id],
    });
  }
});

async function meteredActivity(keyId: string, day: Date) {
  await prisma.requestLog.create({
    data: {
      keyId,
      model: MODEL,
      endpoint: "/api/connect/v1/messages",
      status: 200,
      contents: { create: { request: { prompt: "shared" }, response: { reply: "shared" } } },
    },
  });
  await prisma.spendEvent.create({ data: { keyId, model: MODEL, promptTokens: 10, completionTokens: 5, cost: 0.01 } });
  await prisma.usageDaily.create({ data: { day, keyId, model: MODEL, requests: 1 } });
  await prisma.usageLabelDaily.create({ data: { day, label: "team", value: "robin", keyId, model: MODEL, requests: 1 } });
  await prisma.budgetHold.create({
    data: { holdId: uniqueName("hold"), entityType: "key", entityId: keyId, amount: 1, expiresAt: new Date(Date.now() + 60_000) },
  });
  await prisma.tempBudget.create({ data: { entityType: "key", entityId: keyId, amount: 5, until: new Date(Date.now() + 60_000) } });
}

async function activityCount(keyId: string): Promise<number[]> {
  const byKey = { keyId };
  const held = { entityType: "key", entityId: keyId };
  return Promise.all([
    prisma.requestLog.count({ where: byKey }),
    prisma.requestLogContent.count({ where: { log: byKey } }),
    prisma.spendEvent.count({ where: byKey }),
    prisma.usageDaily.count({ where: byKey }),
    prisma.usageLabelDaily.count({ where: byKey }),
    prisma.budgetHold.count({ where: held }),
    prisma.tempBudget.count({ where: held }),
  ]);
}

test("removing a share deletes its request logs, content, spend, and usage, including rows written afterwards", async () => {
  const host = await hostAccount();
  const { share, owner } = await shareOf([host.provider.id]);
  const other = await prisma.virtualKey.create({ data: { hash: digest(randomToken()), prefix: "it-other", keyAlias: uniqueName("other") } });
  const admin = await ownerSession();
  const day = new Date(Date.UTC(2026, 10, 30));
  try {
    await meteredActivity(share.keyId, day);
    await meteredActivity(other.id, day);
    assert.deepEqual(await activityCount(share.keyId), [1, 1, 1, 1, 1, 1, 1]);

    await runAsPrincipal(admin, () => deleteConnectShare(share.id));
    assert.deepEqual(await activityCount(share.keyId), [0, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(await activityCount(other.id), [1, 1, 1, 1, 1, 1, 1]);
    assert.equal(await prisma.gatewayAuditLog.count({ where: { objectId: share.id, action: "connect_share.delete" } }), 1);

    await meteredActivity(share.keyId, day);
    assert.ok((await purgeLateShareActivity()) >= 6);
    assert.deepEqual(await activityCount(share.keyId), [0, 0, 0, 0, 0, 0, 0]);
    assert.equal(await purgeLateShareActivity(Date.now() + CONNECT_LATE_WRITES_MS + 60_000), 0);
    assert.deepEqual(await activityCount(other.id), [1, 1, 1, 1, 1, 1, 1]);
  } finally {
    await purgeShareActivity([share.keyId, other.id]);
    await cleanup({ providers: [host.provider.id], aliases: [host.alias], keys: [share.keyId, other.id], users: [owner.id, admin.user.id] });
  }
});

test("an invite of this hub cannot be used on itself, and removing an account ends its shares", async () => {
  const host = await hostAccount();
  const { share, invite, owner } = await shareOf([host.provider.id]);
  const admin = await ownerSession();
  try {
    await assert.rejects(
      runAsPrincipal(admin, async () => joinConnectLink({ invite: connectInvite(await hostUrl(), invite), label: "", internal: true })),
      /CONNECT_SELF/,
    );
    await assert.rejects(
      runAsPrincipal(admin, async () => joinConnectLink({ invite: connectInvite(await hostUrl(), invite), label: "", internal: false })),
      /CONNECT_URL_BLOCKED/,
    );
    await assert.rejects(runAsPrincipal(admin, () => joinConnectLink({ invite: "not an invite", label: "", internal: false })), /CONNECT_INVITE_INVALID/);
    await prisma.providerConnection.delete({ where: { id: host.provider.id } });
    assert.equal(await prisma.connectShareAccount.count({ where: { shareId: share.id } }), 0);
    assert.equal(await prisma.connectShare.count({ where: { id: share.id } }), 1);
    const paused = await runAsPrincipal(admin, () =>
      updateConnectShare({ id: share.id, label: share.label, accountIds: [], usageCeiling: 100, enabled: false }),
    );
    assert.deepEqual([paused.enabled, paused.accounts.length], [false, 0]);
  } finally {
    await cleanup({ providers: [host.provider.id], aliases: [host.alias], keys: [share.keyId], users: [owner.id, admin.user.id] });
  }
});

test("an invite works once: the first hub keeps its own secret, and a later hub is turned away and shown to the owner", async () => {
  const host = await hostAccount();
  const { share, invite, owner } = await shareOf([host.provider.id], 100, false);
  const admin = await ownerSession();
  try {
    const baseUrl = await hostUrl();
    const first = await claimConnectInvite({ baseUrl, invite, internal: true });
    const second = await claimConnectInvite({ baseUrl, invite, internal: true });
    assert.ok(first.ok && second.ok);
    assert.notEqual(first.secret, second.secret);
    assert.deepEqual(await readConnectState({ baseUrl, token: first.secret, internal: true }), { ok: false, failure: "CONNECT_REJECTED" });
    assert.deepEqual(await readConnectState({ baseUrl, token: invite, internal: true }), { ok: false, failure: "CONNECT_REJECTED" });
    assert.equal((await readConnectState({ baseUrl, token: second.secret, internal: true })).ok, true);
    const stored = await prisma.connectShare.findUniqueOrThrow({ where: { id: share.id } });
    assert.ok(stored.confirmedAt);
    assert.deepEqual([stored.secretHash, stored.peerName], [digest(second.secret), hubName()]);

    assert.deepEqual(await claimConnectInvite({ baseUrl, invite, internal: true }), { ok: false, failure: "CONNECT_INVITE_USED" });
    assert.equal((await readConnectState({ baseUrl, token: second.secret, internal: true })).ok, true);
    const view = (await runAsPrincipal(admin, () => loadConnectPage())).shares.find((item) => item.id === share.id);
    assert.deepEqual([view?.claimed, view?.refusedPeer, Boolean(view?.refusedAt)], [true, hubName(), true]);
    const actions = await prisma.gatewayAuditLog.findMany({ where: { objectId: share.id }, select: { action: true }, orderBy: { createdAt: "asc" } });
    assert.deepEqual(
      actions.map((row) => row.action),
      ["connect_share.claim", "connect_share.claim", "connect_share.claim_refused"],
    );

    const { secret: totp } = await enrollTotp(admin.user.id);
    const renewed = await runAsPrincipal(admin, async () => renewConnectShareToken({ id: share.id, code: await totpCode(totp) }));
    assert.deepEqual([renewed.share.claimed, renewed.share.refusedAt, renewed.share.refusedPeer], [false, null, ""]);
    assert.deepEqual(await readConnectState({ baseUrl, token: second.secret, internal: true }), { ok: false, failure: "CONNECT_REJECTED" });
    assert.deepEqual(await claimConnectInvite({ baseUrl, invite, internal: true }), { ok: false, failure: "CONNECT_REJECTED" });
    const next = parseConnectInvite(renewed.invite);
    assert.ok(next);
    const reclaimed = await claimConnectInvite({ baseUrl, invite: next.token, internal: true });
    assert.ok(reclaimed.ok);
    assert.equal((await readConnectState({ baseUrl, token: reclaimed.secret, internal: true })).ok, true);
  } finally {
    await prisma.gatewayAuditLog.deleteMany({ where: { objectId: share.id } });
    await cleanup({ providers: [host.provider.id], aliases: [host.alias], keys: [share.keyId], users: [owner.id, admin.user.id] });
  }
});
