import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { ApiProblem } from "@/lib/http/problem";
import { MCP_TOKEN_PREFIX } from "@/lib/keys/kind";
import { rotateKey } from "@/lib/keys/manage";
import { requireApiKeyKind } from "@/lib/management/keys";
import { createMcpToken, issueMcpAccessKey } from "@/lib/mcp/access-tokens";
import { mcpEndpointPath } from "@/lib/mcp/endpoint-paths";
import { serveMcpRoute } from "@/lib/mcp/endpoint-routes";
import { loadKeyMcpAccess, saveKeyMcpAccess } from "@/lib/mcp/key-access";
import { startAuthorization } from "@/lib/oauth/authorize";
import { forgetClientMetadataFailures, registerClient, resolveClient } from "@/lib/oauth/clients";
import { approveConsent, loadConsent, loadConsentServers } from "@/lib/oauth/consent";
import { CLIENT_METADATA_FETCH_LIMIT, REGISTER_LIMIT } from "@/lib/oauth/constants";
import { OAuthError } from "@/lib/oauth/http";
import { oauthIssuer } from "@/lib/oauth/issuer";
import { resourceOfScope } from "@/lib/oauth/resource";
import { tokenEndpoint } from "@/lib/oauth/token";
import type { McpEndpointScope } from "@/types/mcp";
import type { OAuthConsentAccess } from "@/types/oauth";
import type { Permission } from "@/types/auth";
import { closeDatabase, uniqueName } from "./support/database";
import { sessionOf, TestData } from "./support/fixtures";

afterAll(closeDatabase);

const MANAGER: Permission[] = ["keys:read", "keys:manage", "tenancy:read", "tenancy:manage", "mcp:install", "mcp:connect"];

const failsWith = (code: string) => (err: unknown) => err instanceof Error && err.message === code;
const TOOLS = ["search"].map((name) => ({ name, title: "", description: name, inputSchema: { type: "object" } }));

function serverRow(label: string) {
  return db.orm.public.McpServer.create({
    name: uniqueName(label).slice(0, 40),
    url: "http://127.0.0.1:1/mcp",
    internal: true,
    tools: TOOLS,
    toolActions: { search: "read" },
    refreshedAt: new Date(),
  });
}

function keyRow(id: string) {
  return db.orm.public.VirtualKey.where({ id }).firstOrThrow();
}

function challenge(): string {
  return createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");
}

function authorize(clientId: string, redirectUri: string, extra: Record<string, string> = {}) {
  return startAuthorization(
    new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge(),
      code_challenge_method: "S256",
      state: "state-1",
      resource: resourceOfScope(oauthIssuer(), { kind: "kb" }),
      ...extra,
    }),
    uniqueName("ip"),
  );
}

test("authorization errors redirect without consent only to loopback addresses, never to web or app redirect URIs", async () => {
  const web = "https://app.example/oauth/callback";
  const app = "com.example.mcp:/callback";
  const loopback = "http://127.0.0.1/callback";
  const clientIds: string[] = [];
  try {
    for (const redirect of [web, app, loopback]) {
      const registered = await registerClient(
        { client_name: "Redirect check", redirect_uris: [redirect], token_endpoint_auth_method: "none" },
        uniqueName("ip"),
      );
      clientIds.push(registered.client_id);
    }
    const [webClient, appClient, loopbackClient] = clientIds as [string, string, string];

    for (const [clientId, redirect] of [
      [webClient, web],
      [appClient, app],
    ] as const) {
      assert.deepEqual(await authorize(clientId, redirect, { code_challenge_method: "plain" }), { kind: "error", reason: "request_invalid" });
      assert.deepEqual(await authorize(clientId, redirect, { response_type: "token" }), { kind: "error", reason: "request_invalid" });
      assert.deepEqual(await authorize(clientId, redirect, { resource: "https://evil.example/api/v1/mcp" }), {
        kind: "error",
        reason: "request_invalid",
      });
      assert.deepEqual(await authorize(clientId, redirect, { resource: "" }), { kind: "error", reason: "resource_missing" });
      assert.equal((await authorize(clientId, redirect)).kind, "consent");
    }

    const refused = await authorize(loopbackClient, "http://127.0.0.1:45555/callback", { code_challenge_method: "plain" });
    assert.equal(refused.kind, "redirect");
    const location = new URL(refused.kind === "redirect" ? refused.location : "");
    assert.equal(location.origin, "http://127.0.0.1:45555");
    assert.equal(location.searchParams.get("error"), "invalid_request");
    assert.equal(location.searchParams.get("state"), "state-1");
  } finally {
    await db.orm.public.OAuthClient.where((client) => client.id.in(clientIds)).deleteAndCount();
  }
});

test("OAuth grant keys keep the servers the user consented to and stay out of key access editing, rotation, and the management API", async () => {
  const data = new TestData();
  const [granted, extra] = await Promise.all([serverRow("hard-a"), serverRow("hard-b")]);
  try {
    const org = await data.org();
    const owner = sessionOf(await data.user({ orgId: org.id }), { permissions: MANAGER });
    await db.orm.public.McpAssignment.createAndCount([granted, extra].map((server) => ({ serverId: server.id, orgId: org.id, access: "all" })));
    const oauthKey = await issueMcpAccessKey({
      kind: "oauth",
      name: "OAuth app",
      orgId: org.id,
      memberId: null,
      projectId: null,
      userId: owner.user.id,
      serverIds: [granted.id],
      access: { [granted.id]: "read" },
      expiresAt: new Date(Date.now() + 86_400_000),
      allowedIps: [],
      actor: owner.user.id,
    });

    await assert.rejects(
      runAsPrincipal(owner, () => loadKeyMcpAccess(oauthKey.keyId)),
      failsWith("NOT_FOUND"),
    );
    await assert.rejects(
      runAsPrincipal(owner, () => saveKeyMcpAccess({ keyId: oauthKey.keyId, servers: [], serverIds: [granted.id, extra.id] })),
      failsWith("NOT_FOUND"),
    );
    assert.deepEqual((await keyRow(oauthKey.keyId)).mcpServerIds, [granted.id]);

    const token = await runAsPrincipal(owner, () =>
      createMcpToken({
        name: uniqueName("token"),
        target: { kind: "self" },
        servers: [{ serverId: granted.id, access: "inherit" }],
        days: 0,
        allowedIps: [],
      }),
    );
    const apiKey = await data.key({ userId: owner.user.id, orgId: org.id });
    const refusedAsMissing = (err: unknown) => err instanceof ApiProblem && err.code === "NOT_FOUND";
    await assert.rejects(requireApiKeyKind(oauthKey.keyId), refusedAsMissing);
    await assert.rejects(requireApiKeyKind(token.token.id), refusedAsMissing);
    await requireApiKeyKind(apiKey.id);
    await requireApiKeyKind(uniqueName("missing"));

    const grantKey = await keyRow(oauthKey.keyId);
    await assert.rejects(
      runAsPrincipal(owner, () => rotateKey(oauthKey.keyId)),
      failsWith("NOT_FOUND"),
    );
    const untouched = await keyRow(oauthKey.keyId);
    assert.deepEqual([untouched.hash, untouched.prefix, untouched.prevHash], [grantKey.hash, grantKey.prefix, grantKey.prevHash]);
    const before = await keyRow(token.token.id);
    const rotated = await runAsPrincipal(owner, () => rotateKey(token.token.id));
    assert.ok(rotated.key.key.startsWith(MCP_TOKEN_PREFIX));
    const after = await keyRow(token.token.id);
    assert.equal(after.prevHash, before.hash);
    assert.notEqual(after.hash, before.hash);
  } finally {
    await db.orm.public.McpServer.where((server) => server.id.in([granted.id, extra.id])).deleteAndCount();
    await data.cleanup();
  }
});

test("every authenticated MCP request marks its access token as used", async () => {
  const data = new TestData();
  const server = await serverRow("hard-used");
  try {
    const org = await data.org();
    const owner = sessionOf(await data.user({ orgId: org.id }), { permissions: MANAGER });
    await db.orm.public.McpAssignment.create({ serverId: server.id, orgId: org.id, access: "all" });
    const issued = await runAsPrincipal(owner, () =>
      createMcpToken({
        name: uniqueName("token"),
        target: { kind: "self" },
        servers: [{ serverId: server.id, access: "inherit" }],
        days: 0,
        allowedIps: [],
      }),
    );
    const scope: McpEndpointScope = { kind: "server", serverId: server.id };
    assert.equal((await keyRow(issued.token.id)).lastUsedAt, null);

    const res = await serveMcpRoute(
      new Request(`http://hub.local${mcpEndpointPath(scope)}`, { method: "POST", headers: { authorization: `Bearer ${issued.secret}` } }),
      scope,
      async () => new Response("ok"),
    );
    assert.equal(res.status, 200);
    let lastUsedAt: Date | null = null;
    for (let attempt = 0; attempt < 40 && !lastUsedAt; attempt += 1) {
      lastUsedAt = (await keyRow(issued.token.id)).lastUsedAt;
      if (!lastUsedAt) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(lastUsedAt && Date.now() - lastUsedAt.getTime() < 60_000);
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
  }
});

function verifierPair() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

test("the token endpoint requires redirect_uri exactly when the authorization request carried one", async () => {
  const data = new TestData();
  const server = await serverRow("hard-redirect");
  let clientId = "";
  try {
    const org = await data.org();
    const owner = sessionOf(await data.user({ orgId: org.id }), { permissions: MANAGER });
    await db.orm.public.McpAssignment.create({ serverId: server.id, orgId: org.id, access: "all" });
    const redirect = "http://127.0.0.1/callback";
    clientId = (await registerClient({ client_name: "Redirect binding", redirect_uris: [redirect] }, uniqueName("ip"))).client_id;
    const resource = resourceOfScope(oauthIssuer(), { kind: "server", serverId: server.id });

    async function code(sent: string | null) {
      const pair = verifierPair();
      const query: Record<string, string> = {
        response_type: "code",
        client_id: clientId,
        code_challenge: pair.challenge,
        code_challenge_method: "S256",
        resource,
      };
      if (sent !== null) query.redirect_uri = sent;
      const started = await startAuthorization(new URLSearchParams(query), uniqueName("ip"));
      assert.equal(started.kind, "consent");
      const requestId = started.kind === "consent" ? started.requestId : "";
      const approved = await runAsPrincipal(owner, () =>
        approveConsent({ requestId, target: { kind: "self" }, servers: [{ id: server.id, access: "read" }], lifetimeDays: 1 }),
      );
      const callback = new URL(approved.redirect);
      return { code: callback.searchParams.get("code") ?? "", verifier: pair.verifier, landed: `${callback.origin}${callback.pathname}` };
    }
    const exchange = (fields: Record<string, string>) =>
      tokenEndpoint(
        new Request("http://hub.local/oauth/token", { method: "POST" }),
        new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, ...fields }),
        uniqueName("ip"),
      );
    const invalidGrant = (err: unknown) => err instanceof OAuthError && err.code === "invalid_grant";

    const sent = await code("http://127.0.0.1:49152/callback");
    assert.equal(sent.landed, "http://127.0.0.1:49152/callback");
    await assert.rejects(exchange({ code: sent.code, code_verifier: sent.verifier }), invalidGrant);
    const resent = await code("http://127.0.0.1:49152/callback");
    await assert.rejects(exchange({ code: resent.code, code_verifier: resent.verifier, redirect_uri: redirect }), invalidGrant);
    const matched = await code("http://127.0.0.1:49152/callback");
    assert.match(
      (await exchange({ code: matched.code, code_verifier: matched.verifier, redirect_uri: "http://127.0.0.1:49152/callback" })).access_token,
      /^lho_at_/,
    );

    const omitted = await code(null);
    assert.equal(omitted.landed, redirect);
    assert.match((await exchange({ code: omitted.code, code_verifier: omitted.verifier })).access_token, /^lho_at_/);
    const wrong = await code(null);
    await assert.rejects(exchange({ code: wrong.code, code_verifier: wrong.verifier, redirect_uri: "https://evil.example/cb" }), invalidGrant);
  } finally {
    await db.orm.public.OAuthClient.where({ id: clientId }).deleteAndCount();
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
  }
});

test("registration is limited per IP and evicts the oldest never-used registrations instead of refusing everyone", async () => {
  const filler = Array.from({ length: REGISTER_LIMIT.neverUsed }, (_, index) => ({
    id: `lho_client_${uniqueName("filler").replace(/[^a-z0-9]/gi, "")}_${index}`,
    source: "registered",
    redirectUris: ["http://127.0.0.1/callback"],
    createdAt: new Date(Date.UTC(2000, 0, 1, 0, 0, index % 60)),
  }));
  const ip = uniqueName("ip");
  const created: string[] = [];
  try {
    await db.orm.public.OAuthClient.createAndCount(filler);
    const first = await registerClient({ client_name: "After the flood", redirect_uris: ["http://127.0.0.1/cb"] }, ip);
    created.push(first.client_id);
    const neverUsed = db.orm.public.OAuthClient.where({ source: "registered", lastUsedAt: null }).where((client) => client.grants.none());
    assert.ok((await neverUsed.aggregate((aggregate) => ({ rows: aggregate.count() }))).rows <= REGISTER_LIMIT.neverUsed);
    assert.equal(
      (await db.orm.public.OAuthClient.where({ id: first.client_id }).aggregate((aggregate) => ({ rows: aggregate.count() }))).rows,
      1,
    );
    const fillerIds = filler.map((row) => row.id);
    assert.ok(
      (await db.orm.public.OAuthClient.where((client) => client.id.in(fillerIds)).aggregate((aggregate) => ({ rows: aggregate.count() }))).rows <
        filler.length,
    );

    for (let index = 1; index < REGISTER_LIMIT.perClient; index += 1) {
      created.push((await registerClient({ client_name: "Same IP", redirect_uris: ["http://127.0.0.1/cb"] }, ip)).client_id);
    }
    await assert.rejects(registerClient({ client_name: "One too many", redirect_uris: ["http://127.0.0.1/cb"] }, ip), failsWith("RATE_LIMITED"));
    created.push((await registerClient({ client_name: "Other IP", redirect_uris: ["http://127.0.0.1/cb"] }, uniqueName("ip"))).client_id);
  } finally {
    const ids = [...created, ...filler.map((row) => row.id)];
    await db.orm.public.OAuthClient.where((client) => client.id.in(ids)).deleteAndCount();
  }
});

test("client metadata documents are fetched within a per-IP and global budget, with a backoff after failures", async () => {
  const stale = "https://client.invalid/stale/oauth-client.json";
  const ip = uniqueName("ip");
  forgetClientMetadataFailures();
  try {
    await db.orm.public.OAuthClient.create({
      id: stale,
      source: "metadata",
      name: "Stale client",
      redirectUris: ["http://127.0.0.1/cb"],
      metadataExpiresAt: new Date(Date.now() - 60_000),
    });
    const failure = (code: string) => (err: unknown) => err instanceof OAuthError && err.code === code;
    const documents = Array.from(
      { length: CLIENT_METADATA_FETCH_LIMIT.perClient },
      (_, index) => `https://client.invalid/${index}/oauth-client.json`,
    );
    for (const document of documents) await assert.rejects(resolveClient(document, ip), failure("invalid_client"));
    await assert.rejects(resolveClient(documents[0]!, uniqueName("ip")), failure("invalid_client"));
    await assert.rejects(resolveClient("https://client.invalid/next/oauth-client.json", ip), failure("temporarily_unavailable"));
    assert.equal((await resolveClient(stale, ip))?.name, "Stale client");
    assert.deepEqual(
      await startAuthorization(new URLSearchParams({ response_type: "code", client_id: "https://client.invalid/again/oauth-client.json" }), ip),
      { kind: "error", reason: "rate_limited" },
    );
  } finally {
    forgetClientMetadataFailures();
    await db.orm.public.OAuthClient.where({ id: stale }).deleteAndCount();
  }
});

test("the consent page names no server or knowledge base the user cannot grant", async () => {
  const data = new TestData();
  const [foreign, own] = await Promise.all([
    serverRow("hard-foreign"),
    db.orm.public.McpServer.create({
      name: uniqueName("hard-own").slice(0, 40),
      url: "http://127.0.0.1:1/mcp",
      internal: true,
      tools: ["save", "purge"].map((name) => ({ name, title: "", description: name, inputSchema: { type: "object" } })),
      toolActions: { save: "write", purge: "delete" },
      refreshedAt: new Date(),
    }),
  ]);
  const clientIds: string[] = [];
  try {
    const org = await data.org();
    const otherOrg = await data.org();
    const owner = sessionOf(await data.user({ orgId: org.id }), { permissions: ["mcp:connect"] });
    await db.orm.public.McpAssignment.createAndCount([
      { serverId: foreign.id, orgId: otherOrg.id, access: "all" },
      { serverId: own.id, orgId: org.id, access: "all" },
    ]);
    const client = await registerClient({ client_name: "Leak check", redirect_uris: ["http://127.0.0.1/cb"] }, uniqueName("ip"));
    clientIds.push(client.client_id);
    const open = async (serverId: string) => {
      const started = await startAuthorization(
        new URLSearchParams({
          response_type: "code",
          client_id: client.client_id,
          code_challenge: verifierPair().challenge,
          code_challenge_method: "S256",
          resource: resourceOfScope(oauthIssuer(), { kind: "server", serverId }),
        }),
        uniqueName("ip"),
      );
      const requestId = started.kind === "consent" ? started.requestId : "";
      const view = await runAsPrincipal(owner, () => loadConsent(requestId));
      const offer = await runAsPrincipal(owner, () => loadConsentServers({ requestId, target: { kind: "self" } }));
      return { view, offer };
    };
    const blind = (access: OAuthConsentAccess) => ({
      ...access,
      readiness: access.readiness ? { ...access.readiness, serverId: "" } : null,
    });
    const strip = ({ view, offer }: Awaited<ReturnType<typeof open>>) => ({
      ...view,
      requestId: "",
      resource: "",
      endpoint: { kind: view.endpoint.kind },
      access: blind(view.access),
      offer: blind(offer),
    });
    const unknown = await open("cmmissingserver000000000");
    const forbidden = await open(foreign.id);
    assert.deepEqual(strip(forbidden), strip(unknown));
    assert.deepEqual(forbidden.offer, {
      server: null,
      readiness: { serverId: foreign.id, state: "not_available", nextAction: { kind: "none" }, server: null, grant: null },
      knowledgeBases: [],
      locked: true,
    });
    assert.equal(JSON.stringify(forbidden).includes(foreign.name), false);
    assert.equal(forbidden.view.canIssue, true);
    const granted = await open(own.id);
    const offered = granted.offer.server;
    assert.deepEqual(offered && [offered.id, offered.maxAccess, offered.usefulFrom], [own.id, "all", "write"]);
  } finally {
    await db.orm.public.OAuthClient.where((client) => client.id.in(clientIds)).deleteAndCount();
    await db.orm.public.McpServer.where((server) => server.id.in([foreign.id, own.id])).deleteAndCount();
    await data.cleanup();
  }
});
