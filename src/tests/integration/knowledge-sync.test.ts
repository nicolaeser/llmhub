import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, afterAll, beforeAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { permissions, PERMISSIONS } from "@/lib/auth/permissions";
import { acquireLease, releaseLease } from "@/lib/jobs/lease";
import {
  completeKnowledgeOAuth,
  connectionAccessToken,
  createKnowledgeConnection,
  deleteKnowledgeConnection,
  knowledgeOAuthReturn,
  listKnowledgeConnections,
  openSecret,
  sealSecret,
  startKnowledgeOAuth,
  testKnowledgeConnection,
  updateKnowledgeConnection,
  type ConnectionDeps,
} from "@/lib/rag/sync/connections";
import { createSyncSource, updateSyncSource } from "@/lib/rag/sync/console";
import { runSyncSource } from "@/lib/rag/sync/runner";
import type { AuthenticatedSession } from "@/types/auth";
import type { SourceDocumentInput, SourceRunContext } from "@/types/knowledge";
import type { SyncTransport } from "@/types/knowledge-sync";
import { closeDatabase, createUser, ownerSession, uniqueName } from "./support/database";

const PASSWORD = `app-pass-${randomBytes(6).toString("hex")}`;

const dav = { port: 0, files: new Map<string, { body: string; etag: string }>(), auth: [] as string[] };

function multistatus(res: ServerResponse, entries: string[]) {
  res.writeHead(207, { "content-type": "application/xml" });
  res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${entries.join("")}</d:multistatus>`);
}

function davEntry(href: string, folder: boolean, etag = "") {
  return `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${folder ? "<d:resourcetype><d:collection/></d:resourcetype>" : "<d:resourcetype/>"}<d:getetag>"${etag}"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  dav.auth.push(String(req.headers.authorization ?? ""));
  if (req.headers.authorization !== `Basic ${Buffer.from(`anna:${PASSWORD}`).toString("base64")}`) {
    res.writeHead(401);
    res.end();
    return;
  }
  const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
  if (req.method === "PROPFIND") {
    const folder = path.replace(/\/+$/, "") || "/dav";
    const entries = [davEntry(`${folder}/`, true)];
    for (const [name, file] of dav.files)
      if (name.startsWith(`${folder}/`) && !name.slice(folder.length + 1).includes("/")) entries.push(davEntry(name, false, file.etag));
    multistatus(res, entries);
    return;
  }
  const file = dav.files.get(path);
  if (!file) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, { "content-type": "text/markdown" });
  res.end(file.body);
});

async function companySession(
  orgId: string,
  granted = [PERMISSIONS.KNOWLEDGE_MANAGE, PERMISSIONS.KNOWLEDGE_READ],
): Promise<AuthenticatedSession> {
  const user = await createUser({ orgId });
  return {
    error: false,
    sessionId: uniqueName("session"),
    user,
    isOwner: false,
    role: null,
    permissions: [...granted],
    secondFactor: "TOTP",
    ipAddress: null,
    userAgent: null,
  };
}

async function store(orgId: string | null) {
  return db.orm.public.VectorStore.create({
    id: `vs_${randomBytes(12).toString("hex")}`,
    orgId,
    name: uniqueName("kb"),
    embeddingModel: "embed",
  });
}

const as = <T>(session: AuthenticatedSession, fn: () => Promise<T>) => runAsPrincipal(session, fn);

let storeOfA = "";
let storeOfB = "";

const davInput = (overrides: Record<string, unknown> = {}) => ({
  storeId: storeOfA,
  provider: "webdav",
  name: uniqueName("dav").slice(0, 40),
  config: { flavor: "webdav", baseUrl: "https://dav.example.com/remote", username: "anna" },
  secret: { password: PASSWORD },
  ...overrides,
});

function tokenDeps(
  reply: (form: URLSearchParams, url: string) => Response,
  now = Date.now,
): ConnectionDeps & { calls: { url: string; form: URLSearchParams }[] } {
  const calls: { url: string; form: URLSearchParams }[] = [];
  const transport: SyncTransport = async (url, init) => {
    const form = new URLSearchParams(init.body ?? "");
    calls.push({ url, form });
    return reply(form, url);
  };
  return { transport: () => transport, now, calls };
}

let orgA = "";
let orgB = "";
let owner: AuthenticatedSession;
let adminA: AuthenticatedSession;
let adminB: AuthenticatedSession;

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  dav.port = (server.address() as AddressInfo).port;
  orgA = (await db.orm.public.Organization.create({ alias: uniqueName("org-a") })).id;
  orgB = (await db.orm.public.Organization.create({ alias: uniqueName("org-b") })).id;
  owner = await ownerSession();
  adminA = await companySession(orgA);
  adminB = await companySession(orgB);
  storeOfA = (await store(orgA)).id;
  storeOfB = (await store(orgB)).id;
  assert.ok(permissions.includes(PERMISSIONS.KNOWLEDGE_MANAGE));
});

afterAll(async () => {
  server.close();
  await closeDatabase();
});

test("connections stay inside their company and never return or audit their secrets", async () => {
  await assert.rejects(
    as(adminA, () => createKnowledgeConnection(davInput({ storeId: storeOfB }))),
    /NOT_FOUND/,
  );
  const { connection } = await as(adminA, () => createKnowledgeConnection(davInput({ orgId: orgB, internal: true })));
  assert.equal(connection.orgId, orgA);
  assert.equal(connection.config.internal, false);
  assert.equal(connection.hasSecret, true);
  assert.ok(!JSON.stringify(connection).includes(PASSWORD));
  const row = await db.orm.public.KnowledgeConnection.where({ id: connection.id }).firstOrThrow();
  assert.ok(row.sealedSecret.startsWith("enc1:"));
  assert.ok(!row.sealedSecret.includes(PASSWORD));
  assert.equal(openSecret(row.sealedSecret).password, PASSWORD);

  const listA = await as(adminA, () => listKnowledgeConnections(storeOfA));
  assert.ok(listA.connections.some((item) => item.id === connection.id));
  assert.ok(!JSON.stringify(listA).includes(PASSWORD));
  const listB = await as(adminB, () => listKnowledgeConnections(storeOfB));
  assert.ok(!listB.connections.some((item) => item.id === connection.id));
  await assert.rejects(
    as(adminB, () => listKnowledgeConnections(storeOfA)),
    /NOT_FOUND/,
  );
  const ownerListB = await as(owner, () => listKnowledgeConnections(storeOfB));
  assert.ok(!ownerListB.connections.some((item) => item.id === connection.id));
  const forB = await as(owner, () => createKnowledgeConnection(davInput({ storeId: storeOfB })));
  assert.equal(forB.connection.orgId, orgB);
  assert.ok(!(await as(owner, () => listKnowledgeConnections(storeOfA))).connections.some((item) => item.id === forB.connection.id));
  await assert.rejects(
    as(adminB, () => updateKnowledgeConnection({ id: connection.id, name: "x", config: davInput().config })),
    /NOT_FOUND/,
  );
  await assert.rejects(
    as(adminB, () => deleteKnowledgeConnection(connection.id)),
    /NOT_FOUND/,
  );
  await assert.rejects(
    as(adminB, () => testKnowledgeConnection(connection.id)),
    /NOT_FOUND/,
  );
  await assert.rejects(
    as(adminB, () => startKnowledgeOAuth({ id: connection.id, storeId: storeOfB })),
    /NOT_FOUND/,
  );
  await assert.rejects(
    as(owner, () => startKnowledgeOAuth({ id: connection.id, storeId: storeOfB })),
    /NOT_FOUND/,
  );

  await assert.rejects(
    as(adminA, () =>
      createKnowledgeConnection(davInput({ config: { flavor: "webdav", baseUrl: `http://127.0.0.1:${dav.port}/dav`, username: "anna" } })),
    ),
    /CONNECTION_URL_BLOCKED/,
  );
  await assert.rejects(
    as(adminA, () => createKnowledgeConnection(davInput({ config: { flavor: "webdav", baseUrl: "https://10.0.0.8/dav", username: "anna" } }))),
    /CONNECTION_URL_BLOCKED/,
  );
  await assert.rejects(
    as(adminA, () => createKnowledgeConnection(davInput({ secret: {} }))),
    /CONNECTION_SECRET_REQUIRED/,
  );
  const viewer = await companySession(orgA, [PERMISSIONS.KNOWLEDGE_READ]);
  await assert.rejects(
    as(viewer, () => listKnowledgeConnections(storeOfA)),
    /FORBIDDEN/,
  );

  const audits = await db.orm.public.GatewayAuditLog.where({ objectId: connection.id }).all();
  assert.ok(audits.length >= 1);
  assert.ok(!JSON.stringify(audits).includes(PASSWORD));
});

test("editing keeps the stored secret when the field stays empty but asks for it again when the address changes", async () => {
  const { connection } = await as(adminA, () => createKnowledgeConnection(davInput()));
  const renamed = await as(adminA, () =>
    updateKnowledgeConnection({ id: connection.id, name: "Renamed", config: davInput().config, secret: { password: "" } }),
  );
  assert.equal(renamed.connection.name, "Renamed");
  const row = await db.orm.public.KnowledgeConnection.where({ id: connection.id }).firstOrThrow();
  assert.equal(openSecret(row.sealedSecret).password, PASSWORD);
  const moved = { flavor: "webdav", baseUrl: "https://attacker.example.net/dav", username: "anna" };
  await assert.rejects(
    as(adminA, () => updateKnowledgeConnection({ id: connection.id, name: "Renamed", config: moved })),
    /CONNECTION_SECRET_REQUIRED/,
  );
  const rebound = await as(adminA, () =>
    updateKnowledgeConnection({ id: connection.id, name: "Renamed", config: moved, secret: { password: "new-pass" } }),
  );
  assert.equal(rebound.connection.status, "unverified");
  assert.equal(
    openSecret((await db.orm.public.KnowledgeConnection.where({ id: connection.id }).firstOrThrow()).sealedSecret).password,
    "new-pass",
  );
});

test("sources only use connections of their store's company and a used connection cannot be deleted", async () => {
  const storeA = await store(orgA);
  const { connection: connA } = await as(adminA, () => createKnowledgeConnection(davInput()));
  const { connection: connB } = await as(adminB, () => createKnowledgeConnection(davInput({ storeId: storeOfB })));
  const base = { storeId: storeA.id, name: "Handbook", location: { path: "/Handbook" }, include: ["*.md"], runNow: false };
  await assert.rejects(
    as(adminA, () => createSyncSource({ ...base, connectionId: connB.id })),
    /NOT_FOUND/,
  );
  await assert.rejects(
    as(owner, () => createSyncSource({ ...base, connectionId: connB.id })),
    /NOT_FOUND/,
  );
  await assert.rejects(
    as(adminB, () => createSyncSource({ ...base, connectionId: connB.id })),
    /NOT_FOUND/,
  );
  await assert.rejects(
    as(adminA, () => createSyncSource({ ...base, connectionId: connA.id, location: { path: 5 } })),
    /VALIDATION/,
  );
  const { source } = await as(adminA, () => createSyncSource({ ...base, connectionId: connA.id }));
  assert.equal(source.kind, "sync");
  assert.deepEqual(source.config, { path: "/Handbook", include: ["*.md"], exclude: [], maxFileMb: 25 });
  await db.orm.public.KnowledgeSource.where({ id: source.id }).update({
    cursor: { mode: "full", list: { queue: ["x"] }, seen: [], delta: null },
  });
  const updated = await as(adminA, () =>
    updateSyncSource({ id: source.id, name: "Handbook 2", location: { path: "/Other" }, include: [], exclude: ["drafts/**"] }),
  );
  assert.equal(updated.source.name, "Handbook 2");
  assert.deepEqual((await db.orm.public.KnowledgeSource.where({ id: source.id }).firstOrThrow()).cursor, {});
  await assert.rejects(
    as(adminB, () => updateSyncSource({ id: source.id, name: "x", location: { path: "/" } })),
    /NOT_FOUND/,
  );
  await assert.rejects(
    as(adminA, () => deleteKnowledgeConnection(connA.id)),
    /CONNECTION_IN_USE/,
  );
  await db.orm.public.KnowledgeSource.where({ id: source.id }).delete();
  assert.deepEqual(await as(adminA, () => deleteKnowledgeConnection(connA.id)), { id: connA.id });
});

test("the OAuth callback accepts only the pending state of the same person, session, and company, once", async () => {
  const { connection } = await as(adminA, () =>
    createKnowledgeConnection({
      storeId: storeOfA,
      provider: "google_drive",
      name: "Drive",
      config: { clientId: "cid.apps.googleusercontent.com" },
      secret: { clientSecret: "gcs" },
    }),
  );
  assert.equal(connection.status, "needs_auth");
  const { url } = await as(adminA, () => startKnowledgeOAuth({ id: connection.id, storeId: storeOfA }));
  const state = new URL(url).searchParams.get("state")!;
  assert.equal(await knowledgeOAuthReturn(state), storeOfA);
  assert.equal(await knowledgeOAuthReturn(`${connection.id}.forged`), null);
  assert.equal(await knowledgeOAuthReturn(""), null);
  assert.equal(new URL(url).searchParams.get("redirect_uri"), "http://localhost:3000/internal-api/knowledge/connections/oauth/callback");
  const deps = tokenDeps((_form, target) =>
    new URL(target).hostname === "oauth2.googleapis.com"
      ? Response.json({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 })
      : Response.json({ user: { emailAddress: "drive@acme.test" } }),
  );
  const otherSession = { ...adminA, sessionId: uniqueName("session") };
  await assert.rejects(
    as(otherSession, () => completeKnowledgeOAuth({ code: "c", state }, deps)),
    /OAUTH_STATE_INVALID/,
  );
  await assert.rejects(
    as(adminB, () => completeKnowledgeOAuth({ code: "c", state }, deps)),
    /OAUTH_STATE_INVALID/,
  );
  const late = { ...deps, now: () => Date.now() + 11 * 60_000 };
  await assert.rejects(
    as(adminA, () => completeKnowledgeOAuth({ code: "c", state }, late)),
    /OAUTH_STATE_INVALID/,
  );
  await assert.rejects(
    as(adminA, () => completeKnowledgeOAuth({ code: "c", state: `${connection.id}.forged` }, deps)),
    /OAUTH_STATE_INVALID/,
  );
  assert.equal(deps.calls.length, 0);
  assert.deepEqual(await as(adminA, () => completeKnowledgeOAuth({ code: "code-1", state }, deps)), { connectionId: connection.id });
  assert.equal(deps.calls[0]!.form.get("code"), "code-1");
  assert.ok(deps.calls[0]!.form.get("code_verifier"));
  await assert.rejects(
    as(adminA, () => completeKnowledgeOAuth({ code: "code-1", state }, deps)),
    /OAUTH_STATE_INVALID/,
  );
  const row = await db.orm.public.KnowledgeConnection.where({ id: connection.id }).firstOrThrow();
  assert.equal(row.status, "connected");
  assert.equal((row.config as Record<string, unknown>).account, "drive@acme.test");
  const secret = openSecret(row.sealedSecret);
  assert.equal(secret.refreshToken, "rt-1");
  assert.equal(secret.oauthState, undefined);
  assert.equal(secret.oauthStore, undefined);
  assert.equal(await knowledgeOAuthReturn(state), null);
  const view = (await as(adminA, () => listKnowledgeConnections(storeOfA))).connections.find((item) => item.id === connection.id)!;
  assert.ok(!JSON.stringify(view).includes("rt-1") && !JSON.stringify(view).includes("gcs"));
});

test("token refresh waits for another holder of the lock, rotates the refresh token once, and marks revoked grants", async () => {
  const row = await db.orm.public.KnowledgeConnection.create({
    orgId: orgA,
    provider: "google_drive",
    name: "Drive",
    authType: "oauth",
    config: { clientId: "cid" },
    status: "connected",
    sealedSecret: sealSecret({ clientSecret: "cs", refreshToken: "rt-old", accessToken: "stale", accessExpiresAt: String(Date.now() - 1000) }),
  });
  const deps = tokenDeps(() => Response.json({ access_token: "at-new", refresh_token: "rt-new", expires_in: 3600 }));
  const key = `knowledge_connection_token:${row.id}`;
  const lease = await acquireLease(key, 30_000);
  assert.ok(lease);
  const waiting = connectionAccessToken(row.id, deps);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await db.orm.public.KnowledgeConnection.where({ id: row.id }).update({
    sealedSecret: sealSecret({
      clientSecret: "cs",
      refreshToken: "rt-other",
      accessToken: "from-other",
      accessExpiresAt: String(Date.now() + 3_600_000),
    }),
  });
  await releaseLease(key, lease);
  assert.equal(await waiting, "from-other");
  assert.equal(deps.calls.length, 0);

  await db.orm.public.KnowledgeConnection.where({ id: row.id }).update({
    sealedSecret: sealSecret({ clientSecret: "cs", refreshToken: "rt-other", accessToken: "stale", accessExpiresAt: String(Date.now() - 1000) }),
  });
  const [first, second] = await Promise.all([connectionAccessToken(row.id, deps), connectionAccessToken(row.id, deps)]);
  assert.equal(first, "at-new");
  assert.equal(second, "at-new");
  assert.equal(deps.calls.length, 1);
  assert.equal(deps.calls[0]!.form.get("refresh_token"), "rt-other");
  assert.equal(openSecret((await db.orm.public.KnowledgeConnection.where({ id: row.id }).firstOrThrow()).sealedSecret).refreshToken, "rt-new");

  await db.orm.public.KnowledgeConnection.where({ id: row.id }).update({
    sealedSecret: sealSecret({ clientSecret: "cs", refreshToken: "rt-new", accessToken: "stale", accessExpiresAt: String(Date.now() - 1000) }),
  });
  const revoked = tokenDeps(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
  await assert.rejects(connectionAccessToken(row.id, revoked), /CONNECTION_NEEDS_AUTH/);
  assert.equal((await db.orm.public.KnowledgeConnection.where({ id: row.id }).firstOrThrow()).status, "needs_auth");
});

test("a sync run over an internal WebDAV connection adds, skips, and removes documents through the guarded transport", async () => {
  const storeA = await store(orgA);
  const internalBase = `http://127.0.0.1:${dav.port}/dav`;
  await assert.rejects(
    as(adminA, () =>
      createKnowledgeConnection(davInput({ config: { flavor: "webdav", baseUrl: internalBase, username: "anna" }, internal: true })),
    ),
    /CONNECTION_URL_BLOCKED/,
  );
  const { connection } = await as(owner, () =>
    createKnowledgeConnection(
      davInput({ storeId: storeA.id, internal: true, config: { flavor: "webdav", baseUrl: internalBase, username: "anna" } }),
    ),
  );
  assert.equal(connection.config.internal, true);
  const tested = await as(owner, () => testKnowledgeConnection(connection.id));
  assert.equal(tested.connection.status, "connected");
  const renamedByCompany = await as(adminA, () =>
    updateKnowledgeConnection({
      id: connection.id,
      name: "Team DAV",
      config: { flavor: "webdav", baseUrl: internalBase, username: "anna" },
      internal: false,
    }),
  );
  assert.equal(renamedByCompany.connection.config.internal, true);

  dav.files.set("/dav/Handbook/a.md", { body: "# A", etag: "1" });
  dav.files.set("/dav/Handbook/b.md", { body: "# B", etag: "1" });
  dav.files.set("/dav/Handbook/skip.bin", { body: "x", etag: "1" });
  const { source } = await as(adminA, () =>
    createSyncSource({ storeId: storeA.id, connectionId: connection.id, name: "Handbook", location: { path: "/Handbook" }, runNow: false }),
  );
  const docs = new Map<string, { remoteVersion: string; body: string }>();
  const runOnce = async () => {
    const row = await db.orm.public.KnowledgeSource.where({ id: source.id }).firstOrThrow();
    const context: SourceRunContext = {
      source: row,
      store: storeA,
      signal: new AbortController().signal,
      heartbeat: async () => true,
      upsert: async (doc: SourceDocumentInput) => {
        const existed = docs.has(doc.externalId);
        docs.set(doc.externalId, { remoteVersion: doc.remoteVersion, body: new TextDecoder().decode(doc.payload) });
        return existed ? "updated" : "added";
      },
      known: async () => new Map([...docs].map(([id, doc]) => [id, { fileId: id, remoteVersion: doc.remoteVersion, contentHash: "" }])),
      remove: async (ids) => {
        for (const id of ids) docs.delete(id);
        return ids.length;
      },
      saveCursor: async () => undefined,
    };
    return runSyncSource(context);
  };
  const first = await runOnce();
  assert.deepEqual([...docs.keys()].sort(), ["Handbook/a.md", "Handbook/b.md"]);
  assert.equal(first.stats.added, 2);
  assert.equal(first.stats.skipped, 1);
  dav.files.set("/dav/Handbook/a.md", { body: "# A2", etag: "2" });
  dav.files.delete("/dav/Handbook/b.md");
  const second = await runOnce();
  assert.deepEqual(
    { updated: second.stats.updated, unchanged: second.stats.unchanged, removed: second.stats.removed },
    { updated: 1, unchanged: 0, removed: 1 },
  );
  assert.equal(docs.get("Handbook/a.md")!.body, "# A2");

  await db.orm.public.KnowledgeConnection.where({ id: connection.id }).update({ sealedSecret: sealSecret({ password: "wrong" }) });
  await assert.rejects(runOnce(), /CONNECTION_REJECTED/);
  assert.equal((await db.orm.public.KnowledgeConnection.where({ id: connection.id }).firstOrThrow()).status, "error");
  await db.orm.public.KnowledgeConnection.where({ id: connection.id }).update({ status: "needs_auth" });
  await assert.rejects(runOnce(), /CONNECTION_NEEDS_AUTH/);
});
