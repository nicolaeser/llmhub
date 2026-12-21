import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { test, afterAll, afterEach, beforeEach } from "bun:test";
import db from "@/lib/db/prisma";
import { atomic } from "@/lib/db/sql";

import { runAsPrincipal } from "@/lib/auth/delegation";
import {
  deleteConnectLink,
  joinConnectLink,
  loadConnectPage,
  setConnectLinkLogging,
  syncAllConnectLinksNow,
  syncConnectLinkNow,
} from "@/lib/connect/links";
import { CONNECT_MODELS_GAP_MS, CONNECT_REVOKED_RETRY_MS, syncConnectLink, syncDueConnectLinks, withLinkLease } from "@/lib/connect/link-sync";
import { connectBaseUrl, connectInvite, parseConnectInvite } from "@/lib/connect/protocol";
import { CONNECT_LATE_WRITES_MS, purgeLateShareActivity, purgeShareActivity } from "@/lib/connect/share-purge";
import { createConnectShare, deleteConnectShare, renewConnectShareToken, updateConnectShare } from "@/lib/connect/shares";
import { digest, randomToken, seal } from "@/lib/crypto";
import { forgetConnectShares } from "@/lib/gateway/access/connect-gate";
import { isRouterError } from "@/lib/gateway/core";
import { acquireLock, releaseLock } from "@/lib/gateway/catalog/catalog-state";
import { stopLocalCatalogTasks } from "@/lib/gateway/catalog/catalog-tasks";
import { connectClaimRoute, connectStateRoute } from "@/lib/gateway/endpoints/connect-routes";
import { acquireGroup, loadGroup, markRejected } from "@/lib/gateway/routing/runtime";
import { forgetConnectLink, hubName } from "@/lib/gateway/upstreams/connect";
import { claimConnectInvite, readConnectState } from "@/lib/connect/link-client";
import { loadKeyDetailPage, pauseKey, revokeKey, rotateKey, updateKey } from "@/lib/keys/manage";
import { listKeys } from "@/lib/keys/view";
import { refreshCatalog } from "@/lib/models/catalog";
import { loginData } from "@/lib/gateway/upstreams/credentials";
import { readLimitSnapshots } from "@/lib/gateway/upstreams/limit-store";
import { deleteProvider, discoverProvider, loadProviders, relinkProvider, updateProvider } from "@/lib/providers/connections";
import { getPii, savePii } from "@/lib/settings/enterprise";
import type { SignInSession } from "@/types/providers";
import { closeDatabase, createUser, ownerSession, uniqueName } from "./support/database";
import { enrollTotp, totpCode } from "./support/factors";

const MODEL = "claude-it-sonnet";
const UNROUTED = "claude-it-unrouted";
const API_MODEL = "gpt-it-shared";
const DAY_MS = 86_400_000;

let server: Server | null = null;
let catalogLock: string | null = null;

beforeEach(async () => {
  catalogLock = await acquireLock();
});

afterEach(async () => {
  stopLocalCatalogTasks();
  if (catalogLock) await releaseLock(catalogLock);
});

afterAll(async () => {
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
  const provider = await db.orm.public.ProviderConnection.create({
    name: uniqueName("claude"),
    kind: "claude",
    baseUrl: "",
    apiKey: "",
    discovered: [discovered(MODEL), discovered(UNROUTED)],
    login: (relation) => relation.create(loginData(session(account))),
    limitSnapshot: (relation) =>
      relation.create({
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
      }),
  });
  const alias = uniqueName("alias");
  await db.orm.public.ModelGroup.create({
    alias,
    deployments: (relation) => relation.create([{ kind: "claude", model: MODEL, providerId: provider.id }]),
  });
  return { provider, alias, account };
}

async function apiProvider() {
  const provider = await db.orm.public.ProviderConnection.create({
    name: uniqueName("team-openai"),
    kind: "openai",
    baseUrl: "https://api.openai.test/v1",
    apiKey: seal(uniqueName("it-api-credential")),
    discovered: [discovered(API_MODEL)],
  });
  const alias = uniqueName("api-alias");
  await db.orm.public.ModelGroup.create({
    alias,
    deployments: (relation) => relation.create([{ kind: "openai", model: API_MODEL, providerId: provider.id }]),
  });
  return { provider, alias };
}

function connectToken(): string {
  return `lhc_${randomBytes(32).toString("base64url")}`;
}

async function shareOf(providerIds: string[], usageCeiling = 100, claimed = true) {
  const owner = await createUser();
  const invite = connectToken();
  const token = connectToken();
  const key = await db.orm.public.VirtualKey.create({
    hash: digest(randomToken()),
    prefix: "lhc-it",
    keyAlias: "connect it",
    logContent: false,
  });
  const share = await db.orm.public.ConnectShare.create({
    label: uniqueName("share"),
    tokenHash: digest(invite),
    ...(claimed ? { secretHash: digest(token), claimedAt: new Date(), confirmedAt: new Date() } : {}),
    usageCeiling,
    createdById: owner.id,
    keyId: key.id,
    accounts: (relation) => relation.create(providerIds.map((providerId) => ({ providerId }))),
  });
  forgetConnectShares();
  return { share, token, invite, owner };
}

async function linkTo(token: string) {
  return db.orm.public.ConnectLink.create({ label: uniqueName("link"), baseUrl: await hostUrl(), token: seal(token), internal: true });
}

async function mirrored(linkId: string) {
  const rows = await db.orm.public.ConnectAccount.where({ linkId })
    .include("provider", (provider) => provider.include("limitSnapshot"))
    .all();
  return rows.map(({ provider, ...row }) => {
    assert.ok(provider);
    return { ...row, provider };
  });
}

async function cleanup(input: { links?: string[]; providers?: string[]; aliases?: string[]; keys?: string[]; users?: string[] }) {
  stopLocalCatalogTasks();
  const accounts = await db.orm.public.ConnectAccount.where((row) => row.linkId.in(input.links ?? []))
    .select("providerId")
    .all();
  await db.orm.public.ModelGroup.where((row) => row.alias.in(input.aliases ?? [])).deleteAndCount();
  await db.orm.public.ProviderConnection.where((row) =>
    row.id.in([...(input.providers ?? []), ...accounts.map((account) => account.providerId)]),
  ).deleteAndCount();
  await db.orm.public.ConnectLink.where((row) => row.id.in(input.links ?? [])).deleteAndCount();
  await db.orm.public.VirtualKey.where((row) => row.id.in(input.keys ?? [])).deleteAndCount();
  await db.orm.public.User.where((row) => row.id.in(input.users ?? [])).deleteAndCount();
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
    const windows = (mine.provider.limitSnapshot!.limits as { windows: { usedPercent: number }[] }).windows;
    assert.deepEqual(
      windows.map((window) => window.usedPercent),
      [40],
    );
    assert.equal((await db.orm.public.ProviderLogin.where({ providerId: mine.providerId }).all()).length, 0);

    const listed = await readLimitSnapshots([mine.providerId]);
    assert.deepEqual(
      listed.map((item) => item.limits?.windows[0]?.usedPercent),
      [40],
    );

    const stored = await db.orm.public.ConnectLink.where({ id: link.id }).first();
    assert.deepEqual([stored?.status, stored?.usageCeiling, stored?.hostPaused], ["active", 50, false]);

    const version = mine.provider.limitSnapshot?.version;
    await syncConnectLink(link.id, "test");
    const again = (await mirrored(link.id)).find((row) => row.remoteId === first.provider.id)!;
    assert.equal(again.provider.limitSnapshot?.version, version);

    const extra = await db.orm.public.Deployment.create({
      groupAlias: first.alias,
      kind: "claude",
      model: UNROUTED,
      providerId: first.provider.id,
    });
    const modelsOf = async () =>
      ((await db.orm.public.ProviderConnection.where({ id: mine.providerId }).first())!.discovered as { id: string }[]).map((model) => model.id);
    const settle = () =>
      atomic.increment(
        db,
        "ProviderConnection",
        { id: mine.providerId },
        {},
        { updatedAt: new Date(Date.now() - CONNECT_MODELS_GAP_MS - 1_000) },
      );
    await syncConnectLink(link.id, "test");
    assert.deepEqual(await modelsOf(), [MODEL]);
    await settle();
    await syncConnectLink(link.id, "test");
    assert.deepEqual((await modelsOf()).sort(), [MODEL, UNROUTED].sort());
    const guestAlias = uniqueName("mirror");
    await db.orm.public.ModelGroup.create({
      alias: guestAlias,
      deployments: (relation) => relation.create([{ kind: "claude", model: UNROUTED, providerId: mine.providerId }]),
    });
    await db.orm.public.Deployment.where({ id: extra.id }).delete();
    await settle();
    await syncConnectLink(link.id, "test");
    assert.deepEqual(await modelsOf(), [MODEL]);
    assert.equal((await db.orm.public.Deployment.where({ providerId: mine.providerId, model: UNROUTED }).all()).length, 0);
    await db.orm.public.ModelGroup.where({ alias: guestAlias }).deleteAndCount();

    await db.orm.public.ConnectShareAccount.where({ shareId: share.id, providerId: second.provider.id }).deleteAndCount();
    await db.orm.public.ConnectShare.where({ id: share.id }).update({ enabled: false });
    forgetConnectShares();
    const changed = await syncConnectLink(link.id, "test");
    assert.deepEqual([changed?.added, changed?.removed], [0, 1]);
    const left = await mirrored(link.id);
    assert.deepEqual(
      left.map((row) => [row.remoteId, row.status]),
      [[first.provider.id, "paused"]],
    );
    assert.equal((await db.orm.public.ConnectLink.where({ id: link.id }).first())?.hostPaused, true);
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

test("a manual refresh applies a changed model list at once, while the sweep keeps the gap", async () => {
  const host = await hostAccount();
  const { share, token, owner } = await shareOf([host.provider.id]);
  const link = await linkTo(token);
  const admin = await ownerSession();
  try {
    await syncConnectLink(link.id, "test");
    const [row] = await mirrored(link.id);
    const providerId = row!.providerId;
    const modelsOf = async () =>
      ((await db.orm.public.ProviderConnection.where({ id: providerId }).first())!.discovered as { id: string }[])
        .map((model) => model.id)
        .sort();
    const both = [MODEL, UNROUTED].sort();
    const route = () =>
      db.orm.public.Deployment.create({ groupAlias: host.alias, kind: "claude", model: UNROUTED, providerId: host.provider.id });

    const added = await route();
    await syncConnectLink(link.id, "worker");
    assert.deepEqual(await modelsOf(), [MODEL]);
    const synced = await runAsPrincipal(admin, () => syncConnectLinkNow(link.id));
    assert.deepEqual([synced.result?.status, synced.result?.changed], ["active", 1]);
    assert.deepEqual(await modelsOf(), both);

    await db.orm.public.Deployment.where({ id: added.id }).delete();
    const discoveredNow = await runAsPrincipal(admin, () => discoverProvider(providerId));
    assert.deepEqual(
      discoveredNow.models.map((model) => model.id),
      [MODEL],
    );

    await route();
    await assert.rejects(
      runAsPrincipal(admin, () => refreshCatalog()),
      /CATALOG_BUSY/,
    );
    assert.deepEqual(await modelsOf(), both);

    let release = () => {};
    const held = withLinkLease(link.id, () => new Promise<void>((resolve) => (release = resolve)));
    while ((await db.orm.public.Setting.where({ key: `connect_link_sync:${link.id}` }).all()).length === 0) await sleep(10);
    assert.equal(await syncConnectLink(link.id, "worker"), null);
    const waiting = runAsPrincipal(admin, () => syncConnectLinkNow(link.id));
    release();
    await held;
    assert.equal((await waiting).result?.status, "active");

    await db.orm.public.ConnectShareAccount.where({ shareId: share.id }).deleteAndCount();
    forgetConnectShares();
    await assert.rejects(
      runAsPrincipal(admin, () => discoverProvider(providerId)),
      /NOT_FOUND/,
    );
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

test("syncing all links refreshes every hub, counts the ones that failed, and returns their current state", async () => {
  const host = await hostAccount();
  const working = await shareOf([host.provider.id]);
  const ended = await shareOf([host.provider.id]);
  const link = await linkTo(working.token);
  const endedLink = await linkTo(ended.token);
  const admin = await ownerSession();
  try {
    const all = await runAsPrincipal(admin, () => syncAllConnectLinksNow());
    assert.deepEqual([all.synced, all.total], [2, 2]);

    await db.orm.public.Deployment.create({ groupAlias: host.alias, kind: "claude", model: UNROUTED, providerId: host.provider.id });
    await db.orm.public.VirtualKey.where({ id: ended.share.keyId }).update({ blocked: true });
    forgetConnectShares();
    const partial = await runAsPrincipal(admin, () => syncAllConnectLinksNow());
    assert.deepEqual([partial.synced, partial.total], [1, 2]);
    assert.deepEqual(
      [link.id, endedLink.id].map((id) => partial.links.find((view) => view.id === id)?.status),
      ["active", "revoked"],
    );
    const [row] = await mirrored(link.id);
    assert.deepEqual((row!.provider.discovered as { id: string }[]).map((model) => model.id).sort(), [MODEL, UNROUTED].sort());
  } finally {
    await cleanup({
      links: [link.id, endedLink.id],
      providers: [host.provider.id],
      aliases: [host.alias],
      keys: [working.share.keyId, ended.share.keyId],
      users: [working.owner.id, ended.owner.id, admin.user.id],
    });
  }
});

test("refreshing a mirrored account reports the failure of the other hub and keeps its models", async () => {
  const host = await hostAccount();
  const { share, token, owner } = await shareOf([host.provider.id]);
  const link = await linkTo(token);
  const admin = await ownerSession();
  try {
    await syncConnectLink(link.id, "test");
    const [row] = await mirrored(link.id);
    await db.orm.public.VirtualKey.where({ id: share.keyId }).update({ blocked: true });
    forgetConnectShares();
    await assert.rejects(
      runAsPrincipal(admin, () => discoverProvider(row!.providerId)),
      /CONNECT_REJECTED/,
    );
    const [after] = await mirrored(link.id);
    assert.equal(after?.status, "expired");
    assert.deepEqual(after?.provider.discovered, row!.provider.discovered);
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

test("a mirrored account routes like a signed-in account and stops when the share ends", async () => {
  const host = await hostAccount();
  const { share, token, owner } = await shareOf([host.provider.id]);
  const link = await linkTo(token);
  const alias = uniqueName("guest-alias");
  try {
    await syncConnectLink(link.id, "test");
    const [row] = await mirrored(link.id);
    await db.orm.public.ModelGroup.create({
      alias,
      deployments: (relation) => relation.create([{ kind: "claude", model: MODEL, providerId: row!.providerId }]),
    });
    const group = await loadGroup(alias);
    assert.deepEqual(group.mapped[0]?.provider?.connect, {
      linkId: link.id,
      remoteId: host.provider.id,
      status: "active",
      requireNoLogging: false,
      requireNoPii: false,
      held: false,
      holdReason: "none",
    });
    const acquired = await acquireGroup(group, undefined, () => true);
    acquired.release();
    assert.equal(acquired.dep.provider_id, row!.providerId);

    await db.orm.public.VirtualKey.where({ id: share.keyId }).update({ blocked: true });
    forgetConnectShares();
    const revoked = await syncConnectLink(link.id, "test");
    assert.deepEqual([revoked?.status, revoked?.failure], ["revoked", "CONNECT_REJECTED"]);
    assert.deepEqual(
      (await mirrored(link.id)).map((account) => account.status),
      ["expired"],
    );
    assert.equal(await syncDueConnectLinks(Date.now()), 0);
    assert.equal(await syncDueConnectLinks(Date.now() + CONNECT_REVOKED_RETRY_MS + 1_000), 0);
    await db.orm.public.VirtualKey.where({ id: share.keyId }).update({ blocked: false });
    forgetConnectShares();
    await db.orm.public.ConnectLink.where({ id: link.id }).update({ checkedAt: new Date(Date.now() - CONNECT_REVOKED_RETRY_MS - 1_000) });
    assert.equal(await syncDueConnectLinks(Date.now()), 1);
    assert.deepEqual(
      (await mirrored(link.id)).map((account) => account.status),
      ["active"],
    );
    const back = await acquireGroup(await loadGroup(alias), undefined, () => true);
    back.release();
    await db.orm.public.VirtualKey.where({ id: share.keyId }).delete();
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

test("a link with separate logging and PII flags follows what the sharing hub reports and holds its accounts back", async () => {
  const host = await hostAccount();
  const { share, token, owner } = await shareOf([host.provider.id]);
  const link = await linkTo(token);
  const alias = uniqueName("guest-alias");
  const admin = await ownerSession();
  const originalPii = await getPii();
  try {
    await savePii({ ...originalPii, enabled: false });
    await syncConnectLink(link.id, "test");
    const [row] = await mirrored(link.id);
    await db.orm.public.ModelGroup.create({
      alias,
      deployments: (relation) => relation.create([{ kind: "claude", model: MODEL, providerId: row!.providerId }]),
    });
    const acquire = async () => (await acquireGroup(await loadGroup(alias), undefined, () => true)).release();

    const strict = await runAsPrincipal(admin, () => setConnectLinkLogging({ id: link.id, requireNoLogging: true }));
    assert.deepEqual(
      [strict.link.requireNoLogging, strict.link.requireNoPii, strict.link.logging, strict.link.pii, strict.link.held],
      [true, false, "off", "off", false],
    );
    const shareAfterStrict = await db.orm.public.ConnectShare.where({ id: share.id }).first();
    assert.deepEqual([shareAfterStrict?.peerNoLogging, shareAfterStrict?.peerNoPii], [true, false]);
    const initial = await acquireGroup(await loadGroup(alias), undefined, () => true);
    initial.release();

    await db.orm.public.VirtualKey.where({ id: share.keyId }).update({ logContent: true });
    forgetConnectShares();
    markRejected(initial.dep, Date.now() + 30 * 60_000);
    await syncConnectLink(link.id, "test");
    assert.equal((await db.orm.public.ConnectLink.where({ id: link.id }).first())?.hostLogsContent, true);
    await assert.rejects(acquire, (err: unknown) => isRouterError(err, "logged"));
    const changes = await db.orm.public.GatewayAuditLog.where({ objectId: link.id, action: "connect_link.logging_changed" }).all();
    assert.equal(changes.length, 1);

    await db.orm.public.VirtualKey.where({ id: share.keyId }).update({ logContent: false });
    forgetConnectShares();
    await syncConnectLink(link.id, "test");
    await acquire();

    await savePii({ ...originalPii, enabled: true });
    const noPii = await runAsPrincipal(admin, () => setConnectLinkLogging({ id: link.id, requireNoPii: true }));
    assert.deepEqual(
      [noPii.link.requireNoLogging, noPii.link.requireNoPii, noPii.link.pii, noPii.link.held, noPii.link.holdReason],
      [true, true, "on", true, "pii"],
    );
    await assert.rejects(acquire, (err: unknown) => isRouterError(err, "pii"));
    const shareAfterPii = await db.orm.public.ConnectShare.where({ id: share.id }).first();
    assert.deepEqual([shareAfterPii?.peerNoLogging, shareAfterPii?.peerNoPii], [true, true]);

    await db.orm.public.VirtualKey.where({ id: share.keyId }).update({ logContent: true });
    forgetConnectShares();
    markRejected(initial.dep, Date.now() + 30 * 60_000);
    await syncConnectLink(link.id, "test");
    await assert.rejects(acquire, (err: unknown) => isRouterError(err, "logged"));

    const page = await runAsPrincipal(admin, () => loadConnectPage());
    const shared = page.shares.find((item) => item.id === share.id);
    assert.deepEqual([shared?.logsContent, shared?.inspectsPii, shared?.peerNoLogging, shared?.peerNoPii], [true, true, true, true]);
    const linked = page.links.find((item) => item.id === link.id);
    assert.deepEqual([linked?.logging, linked?.pii, linked?.held, linked?.holdReason], ["on", "on", true, "both"]);
    const view = (await runAsPrincipal(admin, () => loadProviders())).connected.find((item) => item.id === row!.providerId);
    assert.deepEqual([view?.connect?.logging, view?.connect?.pii, view?.connect?.held, view?.connect?.holdReason], ["on", "on", true, "both"]);

    const relaxedLogging = await runAsPrincipal(admin, () => setConnectLinkLogging({ id: link.id, requireNoLogging: false }));
    assert.deepEqual(
      [relaxedLogging.link.requireNoLogging, relaxedLogging.link.requireNoPii, relaxedLogging.link.holdReason],
      [false, true, "pii"],
    );
    await assert.rejects(acquire, (err: unknown) => isRouterError(err, "pii"));

    const relaxedBoth = await runAsPrincipal(admin, () => setConnectLinkLogging({ id: link.id, requireNoPii: false }));
    assert.deepEqual([relaxedBoth.link.held, relaxedBoth.link.holdReason], [false, "none"]);
    const shareAfterRelax = await db.orm.public.ConnectShare.where({ id: share.id }).first();
    assert.deepEqual([shareAfterRelax?.peerNoLogging, shareAfterRelax?.peerNoPii], [false, false]);
    await acquire();
  } finally {
    await savePii(originalPii);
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
    assert.deepEqual(view?.connect, {
      linkId: link.id,
      label: link.label,
      status: "active",
      logging: "off",
      pii: (await getPii()).enabled ? "on" : "off",
      held: false,
      holdReason: "none",
    });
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
    assert.equal(
      page.shareable.some((account) => account.providerId === row!.providerId),
      false,
    );
    assert.equal(
      page.shareable.some((account) => account.providerId === host.provider.id),
      true,
    );
    assert.equal(page.shares.find((item) => item.id === share.id)?.accounts[0]?.account, host.account);
    assert.equal(JSON.stringify(page).includes(token), false);

    await assert.rejects(
      runAsPrincipal(admin, () => deleteProvider(row!.providerId)),
      /CONNECT_ACCOUNT/,
    );
    assert.equal((await db.orm.public.ProviderConnection.where({ id: row!.providerId }).all()).length, 1);

    const removed = await runAsPrincipal(admin, () => deleteConnectLink(link.id));
    assert.deepEqual(removed.removed, [row!.providerId]);
    assert.equal((await db.orm.public.ProviderConnection.where({ id: row!.providerId }).all()).length, 0);
    assert.equal((await db.orm.public.ConnectLink.where({ id: link.id }).all()).length, 0);
    assert.equal((await db.orm.public.ProviderConnection.where({ id: host.provider.id }).all()).length, 1);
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
    assert.equal((await db.orm.public.VirtualKey.where({ id: share.keyId }).first())?.keyAlias, "LLM Hub Connect: Robin");
    const audit = await db.orm.public.GatewayAuditLog.where({ objectId: share.id, action: "connect_share.update" }).first();
    assert.deepEqual(JSON.parse(audit!.afterJson), {
      label: "Robin",
      enabled: false,
      usageCeiling: 70,
      allowApi: false,
      budget: 0,
      budgetPeriod: "monthly",
      rpm: 0,
      logContent: false,
      inspectPii: (await getPii()).enabled,
      keyId: share.keyId,
      accounts: [second.provider.id],
    });

    const detail = await runAsPrincipal(admin, () => loadKeyDetailPage(share.keyId));
    assert.deepEqual([detail.key.token_id, detail.key.user_id, detail.key.log_content], [share.keyId, "", false]);

    const secret = (await db.orm.public.VirtualKey.where({ id: share.keyId }).select("hash").first())?.hash;
    await assert.rejects(
      runAsPrincipal(admin, () => rotateKey(share.keyId)),
      /CONNECT_SHARE_KEY/,
    );
    await assert.rejects(
      runAsPrincipal(admin, () => revokeKey(share.keyId)),
      /CONNECT_SHARE_KEY/,
    );
    await assert.rejects(
      runAsPrincipal(admin, () => updateKey({ id: share.keyId, alias: "Robin", memberId: "someone", blocked: false })),
      /CONNECT_SHARE_KEY/,
    );
    const stored = await db.orm.public.VirtualKey.where({ id: share.keyId }).select("hash", "memberId").first();
    assert.deepEqual([stored?.hash, stored?.memberId], [secret, null]);
    assert.equal((await db.orm.public.ConnectShare.where({ id: share.id }).all()).length, 1);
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
    assert.equal((await db.orm.public.ConnectShare.where({ createdById: admin.user.id }).all()).length, 0);

    await runAsPrincipal(admin, () => deleteConnectShare(share.id));
    assert.equal((await db.orm.public.ConnectShare.where({ id: share.id }).all()).length, 0);
    assert.equal((await db.orm.public.VirtualKey.where({ id: share.keyId }).all()).length, 0);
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
  const dayKey = day.toISOString().slice(0, 10);
  await db.orm.public.RequestLog.create({
    keyId,
    model: MODEL,
    endpoint: "/api/connect/v1/messages",
    status: 200,
    contents: (relation) => relation.create({ request: { prompt: "shared" }, response: { reply: "shared" } }),
  });
  await db.orm.public.SpendEvent.create({ keyId, model: MODEL, promptTokens: 10, completionTokens: 5, cost: "0.01" });
  await db.orm.public.UsageDaily.create({ day: dayKey, keyId, model: MODEL, requests: 1 });
  await db.orm.public.UsageLabelDaily.create({ day: dayKey, label: "team", value: "robin", keyId, model: MODEL, requests: 1 });
  await db.orm.public.BudgetHold.create({
    holdId: uniqueName("hold"),
    entityType: "key",
    entityId: keyId,
    amount: "1",
    expiresAt: new Date(Date.now() + 60_000),
  });
  await db.orm.public.TempBudget.create({ entityType: "key", entityId: keyId, amount: "5", until: new Date(Date.now() + 60_000) });
}

async function activityCount(keyId: string): Promise<number[]> {
  const byKey = { keyId };
  const held = { entityType: "key", entityId: keyId };
  const lengths = async (rows: PromiseLike<unknown[]>) => (await rows).length;
  return Promise.all([
    lengths(db.orm.public.RequestLog.where(byKey).select("id").all()),
    lengths(db.orm.public.RequestLogContent.where((content) => content.log.some(byKey)).all()),
    lengths(db.orm.public.SpendEvent.where(byKey).select("id").all()),
    lengths(db.orm.public.UsageDaily.where(byKey).all()),
    lengths(db.orm.public.UsageLabelDaily.where(byKey).all()),
    lengths(db.orm.public.BudgetHold.where(held).all()),
    lengths(db.orm.public.TempBudget.where(held).all()),
  ]);
}

test("removing a share deletes its request logs, content, spend, and usage, including rows written afterwards", async () => {
  const host = await hostAccount();
  const { share, owner } = await shareOf([host.provider.id]);
  const other = await db.orm.public.VirtualKey.create({ hash: digest(randomToken()), prefix: "it-other", keyAlias: uniqueName("other") });
  const admin = await ownerSession();
  const day = new Date(Date.UTC(2026, 10, 30));
  try {
    await meteredActivity(share.keyId, day);
    await meteredActivity(other.id, day);
    assert.deepEqual(await activityCount(share.keyId), [1, 1, 1, 1, 1, 1, 1]);

    await runAsPrincipal(admin, () => deleteConnectShare(share.id));
    assert.deepEqual(await activityCount(share.keyId), [0, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(await activityCount(other.id), [1, 1, 1, 1, 1, 1, 1]);
    assert.equal((await db.orm.public.GatewayAuditLog.where({ objectId: share.id, action: "connect_share.delete" }).all()).length, 1);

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
    await assert.rejects(
      runAsPrincipal(admin, () => joinConnectLink({ invite: "not an invite", label: "", internal: false })),
      /CONNECT_INVITE_INVALID/,
    );
    await db.orm.public.ProviderConnection.where({ id: host.provider.id }).delete();
    assert.equal((await db.orm.public.ConnectShareAccount.where({ shareId: share.id }).all()).length, 0);
    assert.equal((await db.orm.public.ConnectShare.where({ id: share.id }).all()).length, 1);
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
    const stored = await db.orm.public.ConnectShare.where({ id: share.id }).firstOrThrow();
    assert.ok(stored.confirmedAt);
    assert.deepEqual([stored.secretHash, stored.peerName], [digest(second.secret), hubName()]);

    assert.deepEqual(await claimConnectInvite({ baseUrl, invite, internal: true }), { ok: false, failure: "CONNECT_INVITE_USED" });
    assert.equal((await readConnectState({ baseUrl, token: second.secret, internal: true })).ok, true);
    const view = (await runAsPrincipal(admin, () => loadConnectPage())).shares.find((item) => item.id === share.id);
    assert.deepEqual([view?.claimed, view?.refusedPeer, Boolean(view?.refusedAt)], [true, hubName(), true]);
    const actions = await db.orm.public.GatewayAuditLog.where({ objectId: share.id })
      .select("action")
      .orderBy((entry) => entry.createdAt.asc())
      .all();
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
    await db.orm.public.GatewayAuditLog.where({ objectId: share.id }).deleteAndCount();
    await cleanup({ providers: [host.provider.id], aliases: [host.alias], keys: [share.keyId], users: [owner.id, admin.user.id] });
  }
});

function sortedAudit(json: string | null | undefined) {
  const parsed = JSON.parse(json ?? "null") as { accounts: string[] } & Record<string, unknown>;
  return { ...parsed, accounts: [...parsed.accounts].sort() };
}

test("a share with API providers needs a budget, keeps its settings on the metering key, and audits them", async () => {
  const host = await hostAccount();
  const api = await apiProvider();
  const admin = await ownerSession();
  const other = await db.orm.public.VirtualKey.create({ hash: digest(randomToken()), prefix: "it-other", keyAlias: uniqueName("other") });
  const originalPii = await getPii();
  const accountIds = [host.provider.id, api.provider.id];
  let keyId = "";
  try {
    await savePii({ ...originalPii, enabled: true });
    const base = { label: "Robin", accountIds, code: "000000" };
    await assert.rejects(
      runAsPrincipal(admin, () => createConnectShare(base)),
      /ACCOUNT_NOT_FOUND/,
    );
    await assert.rejects(
      runAsPrincipal(admin, () => createConnectShare({ ...base, allowApi: true })),
      /CONNECT_API_BUDGET/,
    );
    assert.equal((await db.orm.public.ConnectShare.where({ createdById: admin.user.id }).all()).length, 0);

    const { secret, recoveryCodes } = await enrollTotp(admin.user.id);
    const created = await runAsPrincipal(admin, async () =>
      createConnectShare({
        ...base,
        allowApi: true,
        budget: 25,
        budgetPeriod: "weekly",
        rpm: 60,
        logContent: true,
        inspectPii: false,
        code: await totpCode(secret),
      }),
    );
    const shareId = created.share.id;
    keyId = created.share.keyId;
    const settings = { allowApi: true, budget: 25, budgetPeriod: "weekly", rpm: 60, logContent: true, inspectPii: false };
    assert.deepEqual(created.share.settings, settings);
    assert.deepEqual(created.share.inspectsPii, false);
    assert.deepEqual(
      created.share.accounts.map((account) => [account.providerId, account.pool, account.account]).sort(),
      [
        [host.provider.id, "subscription", host.account],
        [api.provider.id, "api", api.provider.name],
      ].sort(),
    );
    const keyRow = () =>
      db.orm.public.VirtualKey.where({ id: keyId })
        .select("maxBudget", "budgetDuration", "budgetMode", "rpmLimit", "logContent", "spendResetAt", "userId")
        .firstOrThrow();
    const key = await keyRow();
    assert.deepEqual(
      [Number(key.maxBudget), key.budgetDuration, key.budgetMode, key.rpmLimit, key.logContent, key.userId],
      [25, "7d", "hard", 60, true, null],
    );
    const keyCreatedAt = (await db.orm.public.VirtualKey.where({ id: keyId }).select("createdAt").firstOrThrow()).createdAt;
    assert.deepEqual(created.share.budgetUsage, {
      spend: 0,
      maxBudget: 25,
      boost: 0,
      resetsAt: new Date(keyCreatedAt.getTime() + 7 * DAY_MS).toISOString(),
    });
    await db.orm.public.VirtualKey.where({ id: keyId }).update({ spend: "6.5" });
    await db.orm.public.TempBudget.create({ entityType: "key", entityId: keyId, amount: "5", until: new Date(Date.now() + 3_600_000) });
    const metered = (await runAsPrincipal(admin, () => loadConnectPage())).shares.find((item) => item.id === shareId);
    assert.deepEqual(metered?.budgetUsage, {
      spend: 6.5,
      maxBudget: 25,
      boost: 5,
      resetsAt: new Date(keyCreatedAt.getTime() + 7 * DAY_MS).toISOString(),
    });
    const overrides = await db.orm.public.PolicyOverride.where({ keyId }).all();
    assert.equal(overrides.length, 1);
    assert.equal((overrides[0]!.pii as { enabled: boolean }).enabled, false);
    assert.deepEqual([overrides[0]?.injection, overrides[0]?.secrets, overrides[0]?.rules], [null, null, null]);
    const createAudit = await db.orm.public.GatewayAuditLog.where({ objectId: shareId, action: "connect_share.create" }).firstOrThrow();
    const createdAudit = { label: "Robin", enabled: true, usageCeiling: 100, ...settings, keyId, accounts: [...accountIds].sort() };
    assert.deepEqual(sortedAudit(createAudit.afterJson), createdAudit);

    const update = (change: Record<string, unknown>) =>
      runAsPrincipal(admin, () => updateConnectShare({ id: shareId, label: "Robin", accountIds, usageCeiling: 100, enabled: true, ...change }));
    await assert.rejects(update({ budget: 0 }), /CONNECT_API_BUDGET/);
    const unchanged = await update({});
    assert.deepEqual(unchanged.settings, settings);
    assert.equal((await keyRow()).spendResetAt, null);

    const startedAt = Date.now();
    const changed = await update({ budgetPeriod: "daily", rpm: 0, logContent: false, inspectPii: true });
    const changedSettings = { ...settings, budgetPeriod: "daily", rpm: 0, logContent: false, inspectPii: true };
    assert.deepEqual(changed.settings, changedSettings);
    const after = await keyRow();
    assert.deepEqual(
      [Number(after.maxBudget), after.budgetDuration, after.budgetMode, after.rpmLimit, after.logContent],
      [25, "1d", "hard", 0, false],
    );
    assert.ok(after.spendResetAt && after.spendResetAt.getTime() >= startedAt - 1_000);
    assert.deepEqual(changed.budgetUsage, {
      spend: 6.5,
      maxBudget: 25,
      boost: 5,
      resetsAt: new Date(after.spendResetAt.getTime() + DAY_MS).toISOString(),
    });
    assert.equal((await db.orm.public.PolicyOverride.where({ keyId }).all()).length, 0);
    const updates = await db.orm.public.GatewayAuditLog.where({ objectId: shareId, action: "connect_share.update" })
      .orderBy((entry) => entry.createdAt.asc())
      .all();
    const last = updates.at(-1);
    assert.deepEqual(sortedAudit(last?.beforeJson), createdAudit);
    assert.deepEqual(sortedAudit(last?.afterJson), { ...createdAudit, ...changedSettings });

    await assert.rejects(update({ allowApi: false }), /ACCOUNT_NOT_FOUND/);
    const subscriptionOnly = await update({ allowApi: false, budget: 0, accountIds: [host.provider.id] });
    assert.deepEqual([subscriptionOnly.settings.allowApi, subscriptionOnly.settings.budget], [false, 0]);
    assert.equal(subscriptionOnly.budgetUsage, null);
    assert.deepEqual(
      subscriptionOnly.accounts.map((account) => account.providerId),
      [host.provider.id],
    );
    assert.deepEqual(
      (await db.orm.public.ConnectShareAccount.where({ shareId }).select("providerId").all()).map((row) => row.providerId),
      [host.provider.id],
    );

    const reopen = { allowApi: true, budget: 10, accountIds };
    await assert.rejects(update(reopen), /INVALID_SECOND_FACTOR/);
    assert.equal((await db.orm.public.ConnectShare.where({ id: shareId }).select("allowApi").firstOrThrow()).allowApi, false);
    const reopened = await update({ ...reopen, code: recoveryCodes[0] });
    assert.deepEqual([reopened.settings.allowApi, reopened.settings.budget, reopened.accounts.length], [true, 10, 2]);
    const unchangedApi = await update({ ...reopen, label: "Robin" });
    assert.equal(unchangedApi.settings.allowApi, true);
    await update({ allowApi: false, budget: 0, accountIds: [host.provider.id] });

    const listed = (await listKeys(admin)).map((row) => row.token_id);
    assert.equal(listed.includes(keyId), false);
    assert.equal(listed.includes(other.id), true);
    const detail = await runAsPrincipal(admin, () => loadKeyDetailPage(keyId));
    assert.deepEqual([detail.key.token_id, detail.key.user_id, detail.key.log_content], [keyId, "", false]);

    await runAsPrincipal(admin, () => deleteConnectShare(shareId));
    const removed = await db.orm.public.GatewayAuditLog.where({ objectId: shareId, action: "connect_share.delete" }).firstOrThrow();
    assert.deepEqual(sortedAudit(removed.beforeJson), {
      ...createdAudit,
      ...changedSettings,
      allowApi: false,
      budget: 0,
      accounts: [host.provider.id],
    });
  } finally {
    await savePii(originalPii);
    if (keyId) await db.orm.public.TempBudget.where({ entityType: "key", entityId: keyId }).deleteAndCount();
    await cleanup({
      providers: [host.provider.id, api.provider.id],
      aliases: [host.alias, api.alias],
      keys: [keyId, other.id].filter(Boolean),
      users: [admin.user.id],
    });
  }
});

test("a sync mirrors a shared API provider by name, without limits, routes it through the link, and drops it when API sharing ends", async () => {
  const host = await hostAccount();
  const api = await apiProvider();
  const { share, token, owner } = await shareOf([host.provider.id, api.provider.id]);
  const link = await linkTo(token);
  const admin = await ownerSession();
  const alias = uniqueName("guest-api-alias");
  try {
    const hidden = await syncConnectLink(link.id, "test");
    assert.deepEqual([hidden?.added, hidden?.removed], [1, 0]);
    assert.deepEqual(
      (await mirrored(link.id)).map((row) => row.remoteId),
      [host.provider.id],
    );

    await db.orm.public.ConnectShare.where({ id: share.id }).update({ allowApi: true });
    forgetConnectShares();
    const shown = await syncConnectLink(link.id, "test");
    assert.deepEqual([shown?.added, shown?.removed], [1, 0]);
    const row = (await mirrored(link.id)).find((item) => item.remoteId === api.provider.id);
    assert.ok(row);
    assert.deepEqual(
      [row.provider.kind, row.provider.name, row.provider.apiKey, row.provider.baseUrl, row.account, row.plan, row.status],
      ["openai", api.provider.name, "", connectBaseUrl(link.baseUrl), api.provider.name, "", "active"],
    );
    assert.deepEqual(
      (row.provider.discovered as { id: string }[]).map((model) => model.id),
      [API_MODEL],
    );
    assert.equal(row.provider.limitSnapshot, null);
    assert.equal((await db.orm.public.ProviderLogin.where({ providerId: row.providerId }).all()).length, 0);
    await syncConnectLink(link.id, "test");
    assert.equal((await db.orm.public.ProviderLimitSnapshot.where({ providerId: row.providerId }).all()).length, 0);
    assert.deepEqual(await readLimitSnapshots([row.providerId]), []);

    await db.orm.public.ModelGroup.create({
      alias,
      deployments: (relation) => relation.create([{ kind: "openai", model: API_MODEL, providerId: row.providerId }]),
    });
    const group = await loadGroup(alias);
    assert.equal(group.mapped[0]?.provider?.connect?.remoteId, api.provider.id);
    assert.equal(group.mapped[0]?.provider?.connect?.linkId, link.id);
    const acquired = await acquireGroup(group, undefined, () => true);
    acquired.release();
    assert.equal(acquired.dep.provider_id, row.providerId);

    const page = await runAsPrincipal(admin, () => loadConnectPage());
    assert.deepEqual(
      page.links
        .find((item) => item.id === link.id)
        ?.accounts.map((account) => [account.remoteId, account.kind, account.pool])
        .sort(),
      [
        [host.provider.id, "claude", "subscription"],
        [api.provider.id, "openai", "api"],
      ].sort(),
    );
    assert.equal(
      page.shareable.some((account) => account.providerId === row.providerId),
      false,
    );
    assert.equal(page.shareable.find((account) => account.providerId === api.provider.id)?.pool, "api");
    const view = (await runAsPrincipal(admin, () => loadProviders())).connected.find((item) => item.id === row.providerId);
    assert.equal(view?.connect?.linkId, link.id);

    await db.orm.public.ConnectShare.where({ id: share.id }).update({ allowApi: false });
    forgetConnectShares();
    const dropped = await syncConnectLink(link.id, "test");
    assert.deepEqual([dropped?.added, dropped?.removed], [0, 1]);
    assert.deepEqual(
      (await mirrored(link.id)).map((item) => item.remoteId),
      [host.provider.id],
    );
    assert.equal((await db.orm.public.ProviderConnection.where({ id: row.providerId }).all()).length, 0);
  } finally {
    await cleanup({
      links: [link.id],
      providers: [host.provider.id, api.provider.id],
      aliases: [host.alias, api.alias, alias],
      keys: [share.keyId],
      users: [owner.id, admin.user.id],
    });
  }
});

async function craftedHub(state: unknown): Promise<{ url: string; close: () => Promise<void> }> {
  const crafted = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(state));
  });
  await new Promise<void>((resolve) => crafted.listen(0, "127.0.0.1", () => resolve()));
  return {
    url: `http://127.0.0.1:${(crafted.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => crafted.close(() => resolve())),
  };
}

test("a connected hub keeps no limits for a mirrored API provider and skips kinds it does not know, whatever the other hub sends", async () => {
  const at = new Date().toISOString();
  const limits = {
    plan: "pro",
    windows: [{ scope: "", usedPercent: 99, windowSeconds: 18_000, resetsAt: null, limitReached: true }],
    fetchedAt: at,
  };
  const mirror = (id: string, kind: string, account: string) => ({
    id,
    kind,
    account,
    plan: "",
    status: "active",
    limits,
    models: [discovered(API_MODEL)],
  });
  const hub = await craftedHub({
    protocol: 1,
    hub: { name: "crafted.test", version: "0.1.0" },
    share: { id: "crafted-share", enabled: true, usageCeiling: 100 },
    logging: { content: false, pii: false },
    accounts: [mirror("remote-api", "openai", "T".repeat(300)), mirror("remote-unknown", "not-a-kind", "Unknown")],
    at,
  });
  const link = await db.orm.public.ConnectLink.create({
    label: uniqueName("link"),
    baseUrl: hub.url,
    token: seal(connectToken()),
    internal: true,
  });
  try {
    const result = await syncConnectLink(link.id, "test");
    assert.deepEqual([result?.status, result?.added], ["active", 1]);
    const rows = await mirrored(link.id);
    assert.deepEqual(
      rows.map((row) => [row.remoteId, row.provider.kind, row.provider.name]),
      [["remote-api", "openai", "T".repeat(120)]],
    );
    await syncConnectLink(link.id, "test");
    assert.equal((await db.orm.public.ProviderLimitSnapshot.where({ providerId: rows[0]!.providerId }).all()).length, 0);
  } finally {
    await hub.close();
    await cleanup({ links: [link.id] });
  }
});
