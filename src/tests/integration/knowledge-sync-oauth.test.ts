import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { test, afterAll, beforeAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { PERMISSIONS } from "@/lib/auth/permissions";
import {
  checkConnection,
  completeKnowledgeOAuth,
  connectionAccessToken,
  createKnowledgeConnection,
  deleteKnowledgeConnection,
  disconnectKnowledgeConnection,
  knowledgeOAuthReturn,
  listKnowledgeConnections,
  openSecret,
  sealSecret,
  selectKnowledgeConnectionSite,
  startKnowledgeOAuth,
  syncRuntime,
  updateKnowledgeConnection,
  type ConnectionDeps,
} from "@/lib/rag/sync/connections";
import type { AuthenticatedSession } from "@/types/auth";
import type { KnowledgeConnectionView } from "@/types/knowledge";
import type { SyncTransport } from "@/types/knowledge-sync";
import { closeDatabase, createUser, ownerSession, uniqueName } from "./support/database";

type Call = { url: string; method: string; headers: Record<string, string>; body: string; internal: boolean };

const SITE_A = "11111111-aaaa-bbbb-cccc-000000000001";
const SITE_B = "11111111-aaaa-bbbb-cccc-000000000002";
const ATL_SECRET = "atl-secret";
const ATL_ACCESS = "atl-at";
const ATL_REFRESH = "atl-rt";
const GH_SECRET = "gh-secret";
const GH_ACCESS = "gho_live";
const GL_SECRET = "gl-secret";
const GL_ACCESS = "gl-at-1";
const GL_REFRESH = "gl-rt-1";
const GL_REVOKED = "gl-rt-revoked";
const GHU_ACCESS = "ghu_live";
const GHU_REFRESH = "ghr_live";
const NTN_ACCESS = "ntn-at";
const NTN_SECRET = "ntn-secret";
const NTN_STATIC = "ntn-static";
const S3_SECRET = "s3-secret";
const BROKEN_KEY = "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----";
const GRAPH_APP = "graph-app";
const DRIVE_SA = "drive-sa";
const BROKEN_ACCOUNT = "{}";
const GOOGLE_SECRET = "google-secret";
const GOOGLE_REFRESH = "google-rt";
const GOOGLE_OLD = "google-old";
const LEGACY_APP_SECRET = "legacy-app-secret";
const GOOGLE_NEW = "google-new";
const GRAPH_LEGACY = "graph-legacy";

function fakeProvider(reply: (call: Call) => Response): ConnectionDeps & { calls: Call[] } {
  const calls: Call[] = [];
  const transport =
    (internal: boolean): SyncTransport =>
    async (url, init) => {
      const call = { url, method: init.method, headers: init.headers, body: init.body ?? "", internal };
      calls.push(call);
      return reply(call);
    };
  return { transport, now: Date.now, calls };
}

async function companySession(orgId: string): Promise<AuthenticatedSession> {
  const user = await createUser({ orgId });
  return {
    error: false,
    sessionId: uniqueName("session"),
    user,
    isOwner: false,
    role: null,
    permissions: [PERMISSIONS.KNOWLEDGE_MANAGE, PERMISSIONS.KNOWLEDGE_READ],
    secondFactor: "TOTP",
    ipAddress: null,
    userAgent: null,
  };
}

const as = <T>(session: AuthenticatedSession, fn: () => Promise<T>) => runAsPrincipal(session, fn);

async function signIn(session: AuthenticatedSession, id: string, deps: ConnectionDeps): Promise<URL> {
  const { url } = await as(session, () => startKnowledgeOAuth({ id, storeId: storeA }));
  const authorize = new URL(url);
  const state = authorize.searchParams.get("state")!;
  assert.equal(await knowledgeOAuthReturn(state), storeA);
  await as(session, () => completeKnowledgeOAuth({ code: "code-1", state }, deps));
  assert.equal(await knowledgeOAuthReturn(state), null);
  return authorize;
}

async function viewOf(session: AuthenticatedSession, id: string): Promise<KnowledgeConnectionView> {
  const list = await as(session, () => listKnowledgeConnections(storeA));
  const view = list.connections.find((item) => item.id === id);
  assert.ok(view);
  return view;
}

async function rowOf(id: string) {
  return db.orm.public.KnowledgeConnection.where({ id }).firstOrThrow();
}

let orgA = "";
let storeA = "";
let owner: AuthenticatedSession;
let adminA: AuthenticatedSession;

beforeAll(async () => {
  orgA = (await db.orm.public.Organization.create({ alias: uniqueName("org-oauth") })).id;
  storeA = (
    await db.orm.public.VectorStore.create({
      id: `vs_${randomBytes(12).toString("hex")}`,
      orgId: orgA,
      name: uniqueName("kb"),
      embeddingModel: "embed",
    })
  ).id;
  owner = await ownerSession();
  adminA = await companySession(orgA);
});

afterAll(async () => {
  await closeDatabase();
});

test("Confluence Cloud signs in through Atlassian, asks for the site when several are granted, and then reads through the gateway", async () => {
  const { connection } = await as(adminA, () =>
    createKnowledgeConnection({
      storeId: storeA,
      provider: "confluence",
      authMode: "oauth",
      name: "Wiki",
      config: { flavor: "cloud", clientId: "atl-client" },
      secret: { clientSecret: ATL_SECRET },
    }),
  );
  assert.equal(connection.status, "needs_auth");
  assert.equal(connection.authType, "oauth");
  assert.equal(connection.authMode, "oauth");
  await assert.rejects(
    as(adminA, () =>
      createKnowledgeConnection({
        storeId: storeA,
        provider: "confluence",
        authMode: "oauth",
        name: "DC",
        config: { flavor: "datacenter", clientId: "x" },
        secret: { clientSecret: ATL_SECRET },
      }),
    ),
    /VALIDATION/,
  );
  const deps = fakeProvider((call) => {
    if (call.url === "https://auth.atlassian.com/oauth/token")
      return Response.json({
        access_token: ATL_ACCESS,
        refresh_token: ATL_REFRESH,
        expires_in: 3600,
        scope: "read:confluence-user offline_access",
      });
    if (call.url.endsWith("/oauth/token/accessible-resources"))
      return Response.json([
        { id: SITE_A, url: "https://acme.atlassian.net", name: "Acme", scopes: ["read:confluence-user"] },
        { id: SITE_B, url: "https://acme-eu.atlassian.net", name: "Acme EU", scopes: ["read:confluence-user"] },
      ]);
    if (call.url === `https://api.atlassian.com/ex/confluence/${SITE_B}/wiki/rest/api/user/current`)
      return Response.json({ displayName: "Anna", email: "anna@example.test" });
    return new Response("unexpected", { status: 500 });
  });
  const authorize = await signIn(adminA, connection.id, deps);
  assert.equal(authorize.searchParams.get("audience"), "api.atlassian.com");
  assert.match(authorize.searchParams.get("scope")!, /^offline_access /);
  assert.equal(JSON.parse(deps.calls[0]!.body).client_secret, "atl-secret");

  const pendingSite = await viewOf(adminA, connection.id);
  assert.equal(pendingSite.status, "unverified");
  assert.equal(pendingSite.lastError, "CONNECTION_SITE_REQUIRED");
  assert.deepEqual(
    pendingSite.sites.map((site) => site.name),
    ["Acme", "Acme EU"],
  );
  assert.deepEqual(pendingSite.grant?.scopes, ["read:confluence-user", "offline_access"]);
  assert.equal(pendingSite.grant?.by, adminA.user.id);
  assert.equal(pendingSite.grant?.byName, adminA.user.username);
  assert.equal(pendingSite.grant?.refreshable, true);
  assert.equal(pendingSite.config.grant, undefined);
  await assert.rejects(syncRuntime(connection.id, orgA), /CONNECTION_SITE_REQUIRED/);
  await assert.rejects(
    as(adminA, () => selectKnowledgeConnectionSite({ id: connection.id, siteId: "11111111-aaaa-bbbb-cccc-000000000009" }, deps)),
    /NOT_FOUND/,
  );

  const chosen = await as(adminA, () => selectKnowledgeConnectionSite({ id: connection.id, siteId: SITE_B }, deps));
  assert.equal(chosen.connection.status, "connected");
  assert.equal(chosen.connection.config.cloudId, SITE_B);
  assert.equal(chosen.connection.config.siteUrl, "https://acme-eu.atlassian.net");
  assert.equal(chosen.connection.config.account, "anna@example.test");
  assert.deepEqual(chosen.connection.sites, []);
  const gatewayCall = deps.calls.at(-1)!;
  assert.equal(gatewayCall.headers.authorization, "Bearer atl-at");
  assert.ok(!JSON.stringify(await viewOf(adminA, connection.id)).includes("atl-rt"));

  const disconnected = await as(adminA, () => disconnectKnowledgeConnection(connection.id, deps));
  assert.equal(disconnected.revocation, "unsupported");
  assert.equal(disconnected.connection.status, "needs_auth");
  assert.equal(disconnected.connection.grant, null);
  assert.equal(disconnected.connection.config.cloudId, undefined);
  const secret = openSecret((await rowOf(connection.id)).sealedSecret);
  assert.deepEqual(Object.keys(secret), ["clientSecret"]);
});

test("a GitHub OAuth app token without expiry is revoked at the provider on sign-out and the audit keeps no token", async () => {
  const { connection } = await as(adminA, () =>
    createKnowledgeConnection({
      storeId: storeA,
      provider: "git",
      authMode: "oauth",
      name: "Docs repo",
      config: { flavor: "github", clientId: "gh-client", appType: "oauth_app", scopes: ["repo"] },
      secret: { clientSecret: GH_SECRET },
    }),
  );
  const deps = fakeProvider((call) => {
    if (call.url === "https://github.com/login/oauth/access_token")
      return Response.json({ access_token: GH_ACCESS, scope: "repo", token_type: "bearer" });
    if (call.url === "https://api.github.com/user") return Response.json({ login: "anna" });
    if (call.url === "https://api.github.com/applications/gh-client/grant") return new Response(null, { status: 204 });
    return new Response("unexpected", { status: 500 });
  });
  const authorize = await signIn(adminA, connection.id, deps);
  assert.equal(authorize.searchParams.get("scope"), "repo");
  assert.ok(authorize.searchParams.get("code_challenge"));
  const view = await viewOf(adminA, connection.id);
  assert.equal(view.status, "connected");
  assert.equal(view.config.account, "anna");
  assert.equal(view.grant?.refreshable, false);
  assert.equal(view.grant?.expiresAt, null);
  assert.equal(view.expiresAt, null);
  assert.equal(await connectionAccessToken(connection.id, deps), "gho_live");

  const result = await as(adminA, () => disconnectKnowledgeConnection(connection.id, deps));
  assert.equal(result.revocation, "revoked");
  const revoke = deps.calls.find((call) => call.method === "DELETE")!;
  assert.equal(revoke.headers.authorization, `Basic ${Buffer.from("gh-client:gh-secret").toString("base64")}`);
  assert.deepEqual(JSON.parse(revoke.body), { access_token: GH_ACCESS });
  assert.equal(result.connection.status, "needs_auth");
  await assert.rejects(syncRuntime(connection.id, orgA), /CONNECTION_NEEDS_AUTH/);
  const audits = await db.orm.public.GatewayAuditLog.where({ objectId: connection.id }).all();
  assert.ok(audits.some((row) => row.action === "knowledge_connection.oauth_disconnect"));
  assert.ok(audits.some((row) => row.action === "knowledge_connection.oauth_connect"));
  assert.ok(!JSON.stringify(audits).includes("gho_live") && !JSON.stringify(audits).includes("gh-secret"));
});

test("a self-managed GitLab on a private address refreshes through the private transport, keeps who must sign in again, and is revoked on delete", async () => {
  const base = "http://127.0.0.1:9";
  await assert.rejects(
    as(adminA, () =>
      createKnowledgeConnection({
        storeId: storeA,
        provider: "git",
        authMode: "oauth",
        name: "GitLab",
        internal: true,
        config: { flavor: "gitlab", baseUrl: base, clientId: "gl" },
        secret: { clientSecret: GL_SECRET },
      }),
    ),
    /CONNECTION_URL_BLOCKED/,
  );
  const { connection } = await as(owner, () =>
    createKnowledgeConnection({
      storeId: storeA,
      provider: "git",
      authMode: "oauth",
      name: "GitLab",
      internal: true,
      config: { flavor: "gitlab", baseUrl: base, clientId: "gl" },
      secret: { clientSecret: GL_SECRET },
    }),
  );
  let refreshes = 0;
  const deps = fakeProvider((call) => {
    if (call.url === `${base}/oauth/token`) {
      const form = new URLSearchParams(call.body);
      if (form.get("grant_type") === "refresh_token") {
        refreshes += 1;
        if (form.get("refresh_token") === "gl-rt-revoked") return Response.json({ error: "invalid_grant" }, { status: 400 });
        return Response.json({
          access_token: `gl-at-${refreshes + 1}`,
          refresh_token: `gl-rt-${refreshes + 1}`,
          expires_in: 7200,
          scope: "read_api",
        });
      }
      return Response.json({ access_token: GL_ACCESS, refresh_token: GL_REFRESH, expires_in: 7200, scope: "read_api" });
    }
    if (call.url === `${base}/api/v4/user`) return Response.json({ username: "anna" });
    if (call.url === `${base}/oauth/revoke`) return Response.json({});
    return new Response("unexpected", { status: 500 });
  });
  await signIn(owner, connection.id, deps);
  assert.ok(deps.calls.filter((call) => call.url.startsWith(base)).every((call) => call.internal));
  assert.equal((await viewOf(owner, connection.id)).status, "connected");

  const row = await rowOf(connection.id);
  await db.orm.public.KnowledgeConnection.where({ id: connection.id }).update({
    sealedSecret: sealSecret({ ...openSecret(row.sealedSecret), accessExpiresAt: String(Date.now() - 1000) }),
  });
  assert.equal(await connectionAccessToken(connection.id, deps), "gl-at-2");
  const refresh = deps.calls.filter((call) => call.url === `${base}/oauth/token`).at(-1)!;
  assert.equal(new URLSearchParams(refresh.body).get("redirect_uri"), "http://localhost:3000/internal-api/knowledge/connections/oauth/callback");
  assert.equal(openSecret((await rowOf(connection.id)).sealedSecret).refreshToken, "gl-rt-2");

  const current = await rowOf(connection.id);
  await db.orm.public.KnowledgeConnection.where({ id: connection.id }).update({
    sealedSecret: sealSecret({ ...openSecret(current.sealedSecret), refreshToken: GL_REVOKED, accessExpiresAt: String(Date.now() - 1000) }),
  });
  await assert.rejects(connectionAccessToken(connection.id, deps), /CONNECTION_NEEDS_AUTH/);
  const stale = await viewOf(adminA, connection.id);
  assert.equal(stale.status, "needs_auth");
  assert.equal(stale.grant?.byName, owner.user.username);

  assert.deepEqual(await as(adminA, () => deleteKnowledgeConnection(connection.id, deps)), { id: connection.id });
  const revoke = deps.calls.find((call) => call.url === `${base}/oauth/revoke`)!;
  assert.ok(revoke.internal);
  assert.equal(new URLSearchParams(revoke.body).get("token"), "gl-rt-revoked");
  const audit = await db.orm.public.GatewayAuditLog.where({ objectId: connection.id, action: "knowledge_connection.delete" }).firstOrThrow();
  assert.deepEqual(JSON.parse(audit.afterJson), { revocation: "revoked" });
});

test("a GitHub App user token reports its refresh expiry and Notion shows the workspace from the token answer", async () => {
  const { connection: app } = await as(adminA, () =>
    createKnowledgeConnection({
      storeId: storeA,
      provider: "git",
      authMode: "oauth",
      name: "App",
      config: { flavor: "github", clientId: "Iv1.app", appType: "github_app", scopes: ["repo"] },
      secret: { clientSecret: GH_SECRET },
    }),
  );
  assert.equal(app.config.scopes, undefined);
  const refreshEnds = Date.now() + 15_811_200_000;
  const deps = fakeProvider((call) => {
    if (call.url === "https://github.com/login/oauth/access_token")
      return Response.json({
        access_token: GHU_ACCESS,
        refresh_token: GHU_REFRESH,
        expires_in: 28800,
        refresh_token_expires_in: 15_811_200,
        scope: "",
      });
    if (call.url === "https://api.github.com/user") return Response.json({ login: "anna" });
    if (call.url === "https://api.notion.com/v1/oauth/token")
      return Response.json({ access_token: NTN_ACCESS, workspace_name: "Acme Docs", bot_id: "b" });
    if (call.url === "https://api.notion.com/v1/users/me")
      return Response.json({ object: "user", type: "bot", name: "", bot: { workspace_name: "Acme Docs" } });
    return new Response("unexpected", { status: 500 });
  });
  await signIn(adminA, app.id, deps);
  const appView = await viewOf(adminA, app.id);
  assert.equal(appView.grant?.refreshable, true);
  assert.ok(Math.abs(Date.parse(appView.grant!.expiresAt!) - refreshEnds) < 60_000);

  const { connection: notion } = await as(adminA, () =>
    createKnowledgeConnection({
      storeId: storeA,
      provider: "notion",
      authMode: "oauth",
      name: "Notion",
      config: { clientId: "ntn" },
      secret: { clientSecret: NTN_SECRET },
    }),
  );
  await signIn(adminA, notion.id, deps);
  const tokenCall = deps.calls.find((call) => call.url === "https://api.notion.com/v1/oauth/token")!;
  assert.equal(tokenCall.headers.authorization, `Basic ${Buffer.from("ntn:ntn-secret").toString("base64")}`);
  const notionView = await viewOf(adminA, notion.id);
  assert.equal(notionView.status, "connected");
  assert.equal(notionView.config.account, "Acme Docs");
  assert.equal(notionView.grant?.expiresAt, null);
});

test("switching a static connection to OAuth needs the client secret and drops the stored token", async () => {
  const { connection } = await as(adminA, () =>
    createKnowledgeConnection({ storeId: storeA, provider: "notion", name: "Static", config: {}, secret: { token: NTN_STATIC } }),
  );
  assert.equal(connection.authMode, "static");
  assert.equal(connection.status, "unverified");
  await assert.rejects(
    as(adminA, () => updateKnowledgeConnection({ id: connection.id, name: "Static", authMode: "oauth", config: { clientId: "ntn" } })),
    /CONNECTION_SECRET_REQUIRED/,
  );
  await assert.rejects(
    as(adminA, () =>
      updateKnowledgeConnection({ id: connection.id, name: "Static", authMode: "oauth", config: {}, secret: { clientSecret: NTN_SECRET } }),
    ),
    /VALIDATION/,
  );
  const switched = await as(adminA, () =>
    updateKnowledgeConnection({
      id: connection.id,
      name: "Static",
      authMode: "oauth",
      config: { clientId: "ntn" },
      secret: { clientSecret: NTN_SECRET },
    }),
  );
  assert.equal(switched.connection.authMode, "oauth");
  assert.equal(switched.connection.status, "needs_auth");
  assert.deepEqual(openSecret((await rowOf(connection.id)).sealedSecret), { clientSecret: NTN_SECRET });
  await assert.rejects(
    as(adminA, () =>
      createKnowledgeConnection({
        storeId: storeA,
        provider: "s3",
        authMode: "oauth",
        name: "S3",
        config: { accessKeyId: "a" },
        secret: { secretAccessKey: S3_SECRET },
      }),
    ),
    /VALIDATION/,
  );
});

test("app-only certificates and Google service accounts are sealed, validated, and never returned", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = String(privateKey.export({ type: "pkcs8", format: "pem" }));
  const thumbprint = "a1:b2:c3:d4:e5:f6:07:18:29:3a:4b:5c:6d:7e:8f:90:12:34:56:78";
  const base = {
    storeId: storeA,
    provider: "onedrive",
    authMode: "app_certificate",
    name: "SharePoint",
    config: { tenantId: "contoso.onmicrosoft.com", clientId: "app" },
  };
  await assert.rejects(
    as(adminA, () => createKnowledgeConnection({ ...base, secret: { privateKey: BROKEN_KEY } })),
    /CONNECTION_KEY_INVALID/,
  );
  await assert.rejects(
    as(adminA, () => createKnowledgeConnection({ ...base, secret: { privateKey: pem } })),
    /CONNECTION_THUMBPRINT_REQUIRED/,
  );
  const malformed = { ...base.config, thumbprint: thumbprint.replace(":", "::") };
  await assert.rejects(
    as(adminA, () => createKnowledgeConnection({ ...base, config: malformed, secret: { privateKey: pem } })),
    /CONNECTION_KEY_INVALID/,
  );
  const brokenBundle = `${pem}\n-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----`;
  await assert.rejects(
    as(adminA, () => createKnowledgeConnection({ ...base, config: { ...base.config, thumbprint }, secret: { privateKey: brokenBundle } })),
    /CONNECTION_KEY_INVALID/,
  );
  const { connection } = await as(adminA, () =>
    createKnowledgeConnection({ ...base, config: { ...base.config, thumbprint }, secret: { privateKey: pem } }),
  );
  assert.equal(connection.authMode, "app_certificate");
  assert.equal(connection.config.mode, "app");
  assert.equal(connection.config.credential, "certificate");
  assert.equal(connection.config.thumbprint, "A1B2C3D4E5F60718293A4B5C6D7E8F9012345678");
  assert.equal(connection.hasSecret, true);
  assert.equal(connection.status, "unverified");
  assert.ok(!JSON.stringify(connection).includes("PRIVATE KEY"));
  const deps = fakeProvider((call) => {
    if (call.url === "https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token")
      return Response.json({ access_token: GRAPH_APP, expires_in: 3600 });
    if (call.url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: DRIVE_SA, expires_in: 3600 });
    return new Response("unexpected", { status: 500 });
  });
  assert.equal(await connectionAccessToken(connection.id, deps), "graph-app");
  const assertion = new URLSearchParams(deps.calls[0]!.body);
  assert.equal(assertion.get("client_assertion_type"), "urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
  assert.equal(assertion.get("client_secret"), null);
  await assert.rejects(
    as(adminA, () => disconnectKnowledgeConnection(connection.id, deps)),
    /VALIDATION/,
  );
  await assert.rejects(
    as(adminA, () => startKnowledgeOAuth({ id: connection.id, storeId: storeA })),
    /VALIDATION/,
  );

  const edit = { id: connection.id, authMode: base.authMode, name: "Renamed SharePoint", config: base.config };
  const renamed = await as(adminA, () => updateKnowledgeConnection(edit, deps));
  assert.equal(renamed.connection.config.thumbprint, connection.config.thumbprint);
  assert.equal(await connectionAccessToken(connection.id, deps), GRAPH_APP);
  assert.equal(deps.calls.length, 1);
  await assert.rejects(
    as(adminA, () => updateKnowledgeConnection({ ...edit, secret: { privateKey: pem } }, deps)),
    /CONNECTION_THUMBPRINT_REQUIRED/,
  );
  const sha256 = Array(32).fill("ab").join(":");
  const upgraded = await as(adminA, () => updateKnowledgeConnection({ ...edit, config: { ...base.config, thumbprint: sha256 } }, deps));
  assert.equal(upgraded.connection.config.thumbprint, "AB".repeat(32));
  assert.equal(upgraded.connection.status, "unverified");
  assert.equal(upgraded.connection.expiresAt, null);
  assert.equal(openSecret((await rowOf(connection.id)).sealedSecret).accessToken, undefined);
  assert.equal(await connectionAccessToken(connection.id, deps), GRAPH_APP);
  assert.equal(deps.calls.length, 2);
  const token = new URLSearchParams(deps.calls[1]!.body).get("client_assertion")!;
  const header = JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString());
  assert.deepEqual(header, { alg: "PS256", typ: "JWT", "x5t#S256": Buffer.alloc(32, 0xab).toString("base64url") });

  const account = JSON.stringify({
    type: "service_account",
    client_email: "sync@proj.iam.gserviceaccount.com",
    private_key: pem,
    private_key_id: "k1",
    project_id: "p",
  });
  await assert.rejects(
    as(adminA, () =>
      createKnowledgeConnection({
        storeId: storeA,
        provider: "google_drive",
        authMode: "service_account",
        name: "Drive SA",
        config: {},
        secret: { serviceAccountKey: BROKEN_ACCOUNT },
      }),
    ),
    /CONNECTION_KEY_INVALID/,
  );
  await assert.rejects(
    as(adminA, () =>
      createKnowledgeConnection({
        storeId: storeA,
        provider: "google_drive",
        authMode: "service_account",
        name: "Drive SA",
        config: { subject: "not an email" },
        secret: { serviceAccountKey: account },
      }),
    ),
    /VALIDATION/,
  );
  const { connection: drive } = await as(adminA, () =>
    createKnowledgeConnection({
      storeId: storeA,
      provider: "google_drive",
      authMode: "service_account",
      name: "Drive SA",
      config: { subject: "ops@acme.test" },
      secret: { serviceAccountKey: account },
    }),
  );
  assert.equal(drive.authMode, "service_account");
  assert.equal(drive.config.mode, "service_account");
  assert.equal(drive.config.subject, "ops@acme.test");
  const stored = JSON.parse(openSecret((await rowOf(drive.id)).sealedSecret).serviceAccountKey!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(stored).sort(), ["client_email", "private_key", "private_key_id", "type"]);
  assert.equal(await connectionAccessToken(drive.id, deps), "drive-sa");
  const list = JSON.stringify(await as(adminA, () => listKnowledgeConnections(storeA)));
  assert.ok(!list.includes("PRIVATE KEY") && !list.includes("graph-app") && !list.includes("drive-sa"));

  const rejected = fakeProvider(() => Response.json({ error: "invalid_client" }, { status: 401 }));
  await db.orm.public.KnowledgeConnection.where({ id: connection.id }).update({ sealedSecret: sealSecret({ privateKey: pem }) });
  await assert.rejects(connectionAccessToken(connection.id, rejected), /CONNECTION_REJECTED/);
  const failed = await rowOf(connection.id);
  assert.equal(failed.status, "error");
  assert.equal(failed.lastError, "CONNECTION_REJECTED");
});

test("Google Drive and OneDrive connections stored before sign-in modes existed keep working without a new sign-in", async () => {
  const legacyGoogle = await db.orm.public.KnowledgeConnection.create({
    orgId: orgA,
    provider: "google_drive",
    name: "Old drive",
    authType: "oauth",
    config: { clientId: "cid.apps.googleusercontent.com", internal: false, account: "drive@acme.test" },
    status: "connected",
    sealedSecret: sealSecret({
      clientSecret: GOOGLE_SECRET,
      refreshToken: GOOGLE_REFRESH,
      accessToken: GOOGLE_OLD,
      accessExpiresAt: String(Date.now() - 1000),
    }),
  });
  const legacyApp = await db.orm.public.KnowledgeConnection.create({
    orgId: orgA,
    provider: "onedrive",
    name: "Old SharePoint",
    authType: "oauth",
    config: { mode: "app", tenantId: "contoso.onmicrosoft.com", clientId: "app", internal: false },
    status: "connected",
    sealedSecret: sealSecret({ clientSecret: LEGACY_APP_SECRET }),
  });
  const deps = fakeProvider((call) => {
    if (call.url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: GOOGLE_NEW, expires_in: 3600 });
    if (call.url.startsWith("https://login.microsoftonline.com/")) return Response.json({ access_token: GRAPH_LEGACY, expires_in: 3600 });
    if (call.url.startsWith("https://www.googleapis.com/drive/v3/about")) return Response.json({ user: { emailAddress: "drive@acme.test" } });
    if (call.url.startsWith("https://graph.microsoft.com/")) return Response.json({ value: [{ id: "site", displayName: "Intranet" }] });
    return new Response("unexpected", { status: 500 });
  });
  const googleView = await viewOf(adminA, legacyGoogle.id);
  assert.equal(googleView.authMode, "oauth");
  assert.equal(googleView.hasSecret, true);
  assert.equal(googleView.grant?.by, "");
  assert.equal(googleView.grant?.refreshable, true);
  assert.equal(await connectionAccessToken(legacyGoogle.id, deps), "google-new");
  const refreshed = openSecret((await rowOf(legacyGoogle.id)).sealedSecret);
  assert.equal(refreshed.refreshToken, "google-rt");
  assert.equal(new URLSearchParams(deps.calls[0]!.body).get("refresh_token"), "google-rt");
  assert.equal((await checkConnection(await rowOf(legacyGoogle.id), deps)).status, "connected");

  const appView = await viewOf(adminA, legacyApp.id);
  assert.equal(appView.authMode, "app_secret");
  assert.equal(appView.grant, null);
  assert.equal(await connectionAccessToken(legacyApp.id, deps), "graph-legacy");
  const appCall = deps.calls.find((call) => call.url.startsWith("https://login.microsoftonline.com/"))!;
  assert.equal(new URLSearchParams(appCall.body).get("client_secret"), "legacy-app-secret");

  const renamed = await as(adminA, () =>
    updateKnowledgeConnection({ id: legacyGoogle.id, name: "Drive", config: { clientId: "cid.apps.googleusercontent.com" } }, deps),
  );
  assert.equal(renamed.connection.authMode, "oauth");
  assert.equal(openSecret((await rowOf(legacyGoogle.id)).sealedSecret).refreshToken, "google-rt");
  assert.equal(
    deps.calls.some((call) => call.url.includes("/revoke")),
    false,
  );
});
