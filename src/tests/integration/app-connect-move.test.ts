import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { containsPattern } from "@/lib/db/like";
import { PERMISSIONS as P } from "@/lib/auth/permissions";
import { CONNECT_HUB_HEADER, connectInvite } from "@/lib/connect/protocol";
import { claimConnectShare } from "@/lib/connect/share-claim";
import { purgeShareActivity } from "@/lib/connect/share-purge";
import { digest, randomToken } from "@/lib/crypto";
import { forgetConnectShares } from "@/lib/gateway/access/connect-gate";
import { latestRequests } from "@/lib/gateway/request-logs/requests-feed";
import { loginData } from "@/lib/gateway/upstreams/credentials";
import { GET as connectGet } from "@/app/api/app/v1/connect/route";
import { POST as joinRoute } from "@/app/api/app/v1/connect/links/route";
import { DELETE as deleteLinkRoute } from "@/app/api/app/v1/connect/links/[id]/route";
import { PUT as linkLoggingRoute } from "@/app/api/app/v1/connect/links/[id]/logging/route";
import { GET as logsGet } from "@/app/api/app/v1/logs/route";
import { GET as logsLiveRoute } from "@/app/api/app/v1/logs/live/route";
import { GET as feedRoute } from "@/app/api/app/v1/notifications/route";
import { GET as usageGet } from "@/app/api/app/v1/usage/route";
import { appCall as call, signedInWithRole } from "./support/app-api";
import { closeDatabase, uniqueName } from "./support/database";
import { TestData } from "./support/fixtures";
import type { ConnectLinkView, ConnectShareView } from "@/types/connect";
import type { SignInSession } from "@/types/providers";

const MODEL = "claude-it-move";
let server: Server | null = null;

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await closeDatabase();
});

function connectToken(): string {
  return `lhc_${randomBytes(32).toString("base64url")}`;
}

function signIn(account: string): SignInSession {
  return {
    tokens: { access: `access-${account}`, refresh: `refresh-${account}`, accountId: `id-${account}`, residency: "" },
    expiresAt: Date.now() + 3_600_000,
    account,
    plan: "max",
  };
}

async function sharedAccount(createdById: string) {
  const provider = await db.orm.public.ProviderConnection.create({
    name: uniqueName("claude"),
    kind: "claude",
    baseUrl: "",
    apiKey: "",
    login: (login) => login.create(loginData(signIn(`${uniqueName("owner")}@example.test`))),
  });
  const invite = connectToken();
  const key = await db.orm.public.VirtualKey.create({
    hash: digest(randomToken()),
    prefix: "lhc-it",
    keyAlias: uniqueName("connect"),
    logContent: false,
  });
  const share = await db.orm.public.ConnectShare.create({
    label: uniqueName("share"),
    tokenHash: digest(invite),
    secretHash: digest(connectToken()),
    claimedAt: new Date(),
    confirmedAt: new Date(),
    usageCeiling: 100,
    createdById,
    keyId: key.id,
    accounts: (accounts) => accounts.create([{ providerId: provider.id }]),
  });
  forgetConnectShares();
  return { provider, share, invite };
}

function peer(name: string): Headers {
  return new Headers({ [CONNECT_HUB_HEADER]: name });
}

async function refusals(userId: string, shareId: string): Promise<number> {
  return (
    await db.orm.public.Notification.where({ userId, type: "connect_invite_refused", subjectId: shareId }).aggregate((a) => ({
      total: a.count(),
    }))
  ).total;
}

test("a refused claim of a used invite notifies once per recorded refusal and the app's share view shows it", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  const owner = await data.user();
  const { provider, share, invite } = await sharedAccount(owner.id);
  try {
    const reader = await signedInWithRole(data, [P.PROVIDERS_READ], roleIds);
    const start = Math.floor(Date.now() / 60_000) * 60_000 + 10_000;
    const refuse = (name: string, at: number) =>
      assert.rejects(claimConnectShare(invite, peer(name), at), (err: unknown) => (err as { status?: number }).status === 409);

    await refuse("hub-one", start);
    assert.equal(await refusals(reader.user.id, share.id), 1);
    await refuse("hub-one", start + 1_000);
    await refuse("hub-two", start + 2_000);
    assert.equal(await refusals(reader.user.id, share.id), 1, "one per share and minute, whatever the peer says");
    await refuse("hub-two", start + 120_000);
    assert.equal(await refusals(reader.user.id, share.id), 2);

    const page = await call(connectGet, { token: reader.token });
    const view = (page.data!.shares as ConnectShareView[]).find((row) => row.id === share.id);
    assert.deepEqual([view?.claimed, view?.refusedPeer, Boolean(view?.refusedAt)], [true, "hub-two", true]);
    const feed = await call(feedRoute, { token: reader.token });
    assert.match(JSON.stringify(feed.data), /hub-two tried to use the invite of/);
  } finally {
    await db.orm.public.GatewayAuditLog.where({ objectId: share.id }).deleteAndCount();
    await db.orm.public.ConnectShare.where({ id: share.id }).deleteAndCount();
    await db.orm.public.VirtualKey.where({ id: share.keyId }).deleteAndCount();
    await db.orm.public.ProviderConnection.where({ id: provider.id }).deleteAndCount();
    await data.cleanup();
    if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});

test("joining with an invite another hub already used answers CONNECT_INVITE_USED through the app API", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  server = createServer((req, res) => {
    req.resume();
    res.writeHead(409, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ error: { message: "this invite was already used by another hub", type: "conflict", code: "invite_already_used" } }),
    );
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  try {
    const manager = await signedInWithRole(data, [P.PROVIDERS_READ, P.PROVIDERS_MANAGE], roleIds);
    const invite = connectInvite(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, connectToken());
    const joined = await call(joinRoute, { method: "POST", token: manager.token, body: { invite, internal: true } });
    assert.deepEqual([joined.status, joined.code], [409, "CONNECT_INVITE_USED"]);
    assert.equal(
      (
        await db.orm.public.ConnectLink.where((row) => row.label.like(containsPattern("127.0.0.1"))).aggregate((a) => ({
          total: a.count(),
        }))
      ).total,
      0,
    );
  } finally {
    await data.cleanup();
    if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});

async function liveText(token: string, since: string): Promise<string> {
  const controller = new AbortController();
  const res = await logsLiveRoute(
    new Request(`http://hub.local/api/app/v1/logs/live?since=${encodeURIComponent(since)}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    }),
    { params: Promise.resolve({}) },
  );
  assert.equal(res.status, 200);
  const stream = res.body!.getReader();
  let text = "";
  for (let read = 0; read < 8 && !/event: rows/.test(text); read += 1) {
    const chunk = await Promise.race([
      stream.read(),
      new Promise<{ done: true; value: undefined }>((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), 3_000)),
    ]);
    if (chunk.done) break;
    text += new TextDecoder().decode(chunk.value);
  }
  controller.abort();
  await stream.cancel().catch(() => {});
  return text;
}

test("a request served to a connected hub is not live, but the list, usage and the share stats show it after a reload", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  const owner = await data.user();
  const { provider, share } = await sharedAccount(owner.id);
  const local = await db.orm.public.VirtualKey.create({
    hash: digest(randomToken()),
    prefix: "it-local",
    keyAlias: uniqueName("local"),
  });
  try {
    const viewer = await signedInWithRole(data, [P.SPEND_READ, P.SPEND_READ_ALL, P.PROVIDERS_READ], roleIds);
    const since = new Date(Date.now() - 1_000).toISOString();
    const day = new Date().toISOString().slice(0, 10);
    const plain = await db.orm.public.RequestLog.create({
      keyId: local.id,
      model: MODEL,
      endpoint: "/api/v1/chat/completions",
      status: 200,
      createdAt: new Date(Date.now() - 500),
    });
    const shared = await db.orm.public.RequestLog.create({
      keyId: share.keyId,
      providerId: provider.id,
      model: MODEL,
      endpoint: "/api/connect/v1/messages",
      status: 200,
      promptTokens: 10,
      completionTokens: 5,
      cost: "0.01",
    });
    await db.orm.public.UsageDaily.create({ day, keyId: share.keyId, model: MODEL, requests: 1 });

    const pointer = await latestRequests({});
    assert.notEqual(pointer.requestId, shared.id, "the live requests topic never points at a Connect request");
    const live = await liveText(viewer.token, since);
    assert.match(live, /event: rows/);
    assert.ok(live.includes(plain.id), "the live rows carry the local request");
    assert.equal(live.includes(shared.id), false, "the live rows leave the Connect request out");

    const list = await call(logsGet, { token: viewer.token, search: `?keyId=${share.keyId}` });
    assert.ok(JSON.stringify(list.data).includes(shared.id), "the list shows it after a reload");
    const usage = await call(usageGet, { token: viewer.token, search: `?days=1&keyId=${share.keyId}` });
    assert.equal((usage.data as { count?: number } | null)?.count, 1, "usage counts it");
    const page = await call(connectGet, { token: viewer.token });
    const view = (page.data!.shares as ConnectShareView[]).find((row) => row.id === share.id);
    assert.equal(view?.usage.requests, 1, "the share stats count it");
  } finally {
    await purgeShareActivity([share.keyId, local.id]);
    await db.orm.public.ConnectShare.where({ id: share.id }).deleteAndCount();
    await db.orm.public.VirtualKey.where((row) => row.id.in([share.keyId, local.id])).deleteAndCount();
    await db.orm.public.ProviderConnection.where({ id: provider.id }).deleteAndCount();
    await data.cleanup();
    if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});

test("joining with privacy flags and toggling them through PUT /connect/links/{id}/logging syncs held state", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  const secret = connectToken();
  const peerServer = createServer((req, res) => {
    req.resume();
    if (req.url?.endsWith("/api/connect/v1/claim")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ protocol: 1, secret }));
      return;
    }
    if (req.url?.endsWith("/api/connect/v1/state")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          protocol: 1,
          hub: { name: "Peer Hub", version: "1.0.0" },
          share: { id: "share-peer-1", enabled: true, usageCeiling: 100 },
          logging: { content: true, pii: true },
          accounts: [],
          at: new Date().toISOString(),
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => peerServer.listen(0, "127.0.0.1", () => resolve()));
  let linkId: string | null = null;
  try {
    const manager = await signedInWithRole(data, [P.PROVIDERS_READ, P.PROVIDERS_MANAGE], roleIds);
    const invite = connectInvite(`http://127.0.0.1:${(peerServer.address() as AddressInfo).port}`, connectToken());
    const joined = await call(joinRoute, {
      method: "POST",
      token: manager.token,
      body: { invite, internal: true, requireNoLogging: true, requireNoPii: true },
    });
    assert.equal(joined.status, 200, JSON.stringify(joined));
    const link = joined.data?.link as ConnectLinkView;
    linkId = link.id;
    assert.deepEqual(
      [link.requireNoLogging, link.requireNoPii, link.logging, link.pii, link.held, link.holdReason],
      [true, true, "on", "on", true, "both"],
    );

    const empty = await call(linkLoggingRoute, { method: "PUT", token: manager.token, params: { id: linkId }, body: {} });
    assert.equal(empty.status, 422);

    const dropLogging = await call(linkLoggingRoute, {
      method: "PUT",
      token: manager.token,
      params: { id: linkId },
      body: { requireNoLogging: false },
    });
    assert.equal(dropLogging.status, 200, JSON.stringify(dropLogging));
    const afterLogging = dropLogging.data?.link as ConnectLinkView;
    assert.deepEqual(
      [afterLogging.requireNoLogging, afterLogging.requireNoPii, afterLogging.held, afterLogging.holdReason],
      [false, true, true, "pii"],
    );

    const dropPii = await call(linkLoggingRoute, {
      method: "PUT",
      token: manager.token,
      params: { id: linkId },
      body: { requireNoPii: false },
    });
    assert.equal(dropPii.status, 200, JSON.stringify(dropPii));
    const afterPii = dropPii.data?.link as ConnectLinkView;
    assert.deepEqual([afterPii.requireNoLogging, afterPii.requireNoPii, afterPii.held, afterPii.holdReason], [false, false, false, "none"]);

    assert.equal((await call(deleteLinkRoute, { method: "DELETE", token: manager.token, params: { id: linkId } })).status, 200);
    linkId = null;
  } finally {
    await new Promise<void>((resolve) => peerServer.close(() => resolve()));
    if (linkId) await db.orm.public.ConnectLink.where({ id: linkId }).deleteAndCount();
    await data.cleanup();
    if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});
