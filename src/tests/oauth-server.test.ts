import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "bun:test";
import { parseClientMetadata, isMetadataClientId } from "@/lib/oauth/clients";
import { clientCredentials, OAuthError, readParams } from "@/lib/oauth/http";
import { authorizationServerMetadata, protectedResourceMetadata } from "@/lib/oauth/metadata";
import { chooseRedirectUri, redirectDisplay, redirectKind, redirectUriMatches, withQuery } from "@/lib/oauth/redirect-uri";
import { audienceCovers, bearerChallenge, endpointScopeOfPath, issuerOf, parseResource, resourceMetadataUrl } from "@/lib/oauth/resource";
import {
  isAccessToken,
  isAuthorizationCode,
  isOAuthToken,
  isRefreshToken,
  newAccessToken,
  newAuthorizationCode,
  newRefreshToken,
  validChallenge,
  verifierMatches,
} from "@/lib/oauth/tokens";

const ISSUER = "https://hub.example.com";

const oauthFailure = (code: string) => (err: unknown) => err instanceof OAuthError && err.code === code;

test("the issuer is the origin of the public app URL", () => {
  assert.equal(issuerOf("https://hub.example.com/"), ISSUER);
  assert.equal(issuerOf("HTTPS://Hub.Example.com:443/console"), ISSUER);
  assert.equal(issuerOf("http://localhost:3000"), "http://localhost:3000");
  assert.equal(issuerOf("not a url"), "");
});

test("MCP paths map to exactly one endpoint scope", () => {
  assert.equal(endpointScopeOfPath("/api/v1/mcp"), null);
  assert.equal(endpointScopeOfPath("/api/v1/mcp/sse"), null);
  assert.equal(endpointScopeOfPath("/api/v1/mcp/messages"), null);
  assert.equal(endpointScopeOfPath("/api/v1/mcp/servers"), null);
  assert.deepEqual(endpointScopeOfPath("/api/v1/mcp/cm1abc"), { kind: "server", serverId: "cm1abc" });
  assert.deepEqual(endpointScopeOfPath("/api/v1/mcp/cm1abc/sse"), { kind: "server", serverId: "cm1abc" });
  assert.deepEqual(endpointScopeOfPath("/api/v1/mcp/cm1abc/messages"), { kind: "server", serverId: "cm1abc" });
  assert.deepEqual(endpointScopeOfPath("/api/v1/mcp/cm1abc/pve-01"), { kind: "server", serverId: "cm1abc", instance: "pve-01" });
  assert.deepEqual(endpointScopeOfPath("/api/v1/mcp/cm1abc/pve-01/sse"), { kind: "server", serverId: "cm1abc", instance: "pve-01" });
  assert.deepEqual(endpointScopeOfPath("/api/v1/mcp/cm1abc/default/messages"), { kind: "server", serverId: "cm1abc", instance: "default" });
  assert.equal(endpointScopeOfPath("/api/v1/mcp/cm1abc/pve-01/other"), null);
  assert.equal(endpointScopeOfPath("/api/v1/mcp/cm1abc/pve-01/sse/messages"), null);
  assert.equal(endpointScopeOfPath("/api/v1/mcp/cm1abc/bad%2Fslug"), null);
  assert.equal(endpointScopeOfPath("/api/v1/mcp/cm1abc/sse/messages"), null);
  assert.equal(endpointScopeOfPath("/api/v1/mcp/bad%2Fid"), null);
  assert.deepEqual(endpointScopeOfPath("/api/v1/mcpkb"), { kind: "kb" });
  assert.deepEqual(endpointScopeOfPath("/api/v1/mcpkb/sse"), { kind: "kb" });
  assert.deepEqual(endpointScopeOfPath("/api/v1/mcpkb/messages"), { kind: "kb" });
  assert.deepEqual(endpointScopeOfPath("/api/v1/mcpkb/vs_abc"), { kind: "kb", storeId: "vs_abc" });
  assert.deepEqual(endpointScopeOfPath("/api/v1/mcpkb/vs_abc/messages"), { kind: "kb", storeId: "vs_abc" });
  assert.equal(endpointScopeOfPath("/api/v1/mcpkb/vs_abc/x/y"), null);
  assert.deepEqual(endpointScopeOfPath("/api/v1/mcpsys"), { kind: "system" });
  assert.deepEqual(endpointScopeOfPath("/api/v1/mcpsys/sse"), { kind: "system" });
  assert.equal(endpointScopeOfPath("/api/v1/mcpsys/other"), null);
  assert.equal(endpointScopeOfPath("/api/v1/mcpx"), null);
  assert.equal(endpointScopeOfPath("/api/v1/chat/completions"), null);
  assert.equal(endpointScopeOfPath("/api/subscription/v1/mcp"), null);
});

test("resource indicators must name a canonical MCP endpoint of this hub", () => {
  assert.deepEqual(parseResource(`${ISSUER}/api/v1/mcp/s1`, ISSUER), {
    resource: `${ISSUER}/api/v1/mcp/s1`,
    scope: { kind: "server", serverId: "s1" },
  });
  assert.deepEqual(parseResource("HTTPS://HUB.example.com/api/v1/mcp/s1/", ISSUER)?.resource, `${ISSUER}/api/v1/mcp/s1`);
  assert.deepEqual(parseResource(`${ISSUER}/api/v1/mcpkb`, ISSUER)?.scope, { kind: "kb" });
  assert.deepEqual(parseResource(`${ISSUER}/api/v1/mcpkb/vs_1`, ISSUER)?.scope, { kind: "kb", storeId: "vs_1" });
  assert.deepEqual(parseResource(`${ISSUER}/api/v1/mcpsys`, ISSUER)?.scope, { kind: "system" });
  for (const bad of [
    ISSUER,
    `${ISSUER}/api/v1/mcp`,
    "https://other.example.com/api/v1/mcp/s1",
    "http://hub.example.com/api/v1/mcp/s1",
    `${ISSUER}/api/v1/mcp/s1#frag`,
    `${ISSUER}/api/v1/mcp/s1?x=1`,
    `${ISSUER}/api/v1/mcp/sse`,
    `${ISSUER}/api/v1/mcp/servers`,
    `${ISSUER}/api/v1/mcp/s1/sse`,
    `${ISSUER}/api/v1/mcpkb/sse`,
    `${ISSUER}/api/v1/mcpkb/vs_1/messages`,
    `${ISSUER}/api/v1/mcpsys/sse`,
    `${ISSUER}/api/v1/chat/completions`,
    `https://user@hub.example.com/api/v1/mcp/s1`,
    "hub.example.com/api/v1/mcp/s1",
    "",
  ]) {
    assert.equal(parseResource(bad, ISSUER), null, bad);
  }
});

test("a token audience covers only the endpoint it was issued for", () => {
  const server = `${ISSUER}/api/v1/mcp/s1`;
  const allKb = `${ISSUER}/api/v1/mcpkb`;
  const oneKb = `${ISSUER}/api/v1/mcpkb/vs_1`;
  const system = `${ISSUER}/api/v1/mcpsys`;
  assert.equal(audienceCovers(server, ISSUER, "/api/v1/mcp/s1"), true);
  assert.equal(audienceCovers(server, ISSUER, "/api/v1/mcp/s1/sse"), true);
  assert.equal(audienceCovers(server, ISSUER, "/api/v1/mcp/s1/messages"), true);
  assert.equal(audienceCovers(server, ISSUER, "/api/v1/mcp/s2"), false);
  assert.equal(audienceCovers(server, ISSUER, "/api/v1/mcp"), false);
  assert.equal(audienceCovers(server, ISSUER, "/api/v1/mcpkb"), false);
  assert.equal(audienceCovers(server, ISSUER, "/api/v1/chat/completions"), false);
  assert.equal(audienceCovers(allKb, ISSUER, "/api/v1/mcpkb/sse"), true);
  assert.equal(audienceCovers(allKb, ISSUER, "/api/v1/mcpkb/vs_1"), false);
  assert.equal(audienceCovers(oneKb, ISSUER, "/api/v1/mcpkb/vs_1/messages"), true);
  assert.equal(audienceCovers(oneKb, ISSUER, "/api/v1/mcpkb/vs_2"), false);
  assert.equal(audienceCovers(oneKb, ISSUER, "/api/v1/mcpkb"), false);
  assert.equal(audienceCovers(system, ISSUER, "/api/v1/mcpsys/messages"), true);
  assert.equal(audienceCovers(system, ISSUER, "/api/v1/mcp"), false);
  assert.equal(audienceCovers(ISSUER, ISSUER, "/api/v1/mcp"), false);
  assert.equal(audienceCovers(`${ISSUER}/api/v1/mcp`, ISSUER, "/api/v1/mcp"), false);
  assert.equal(audienceCovers(server, "https://moved.example.com", "/api/v1/mcp/s1"), false);
  assert.equal(audienceCovers(server, ISSUER, ""), false);
});

test("a pinned instance endpoint is its own OAuth resource", () => {
  const server = `${ISSUER}/api/v1/mcp/s1`;
  const pinned = `${ISSUER}/api/v1/mcp/s1/pve-01`;
  assert.deepEqual(parseResource(pinned, ISSUER), { resource: pinned, scope: { kind: "server", serverId: "s1", instance: "pve-01" } });
  assert.equal(parseResource(`${pinned}/sse`, ISSUER), null);
  assert.equal(parseResource(`${ISSUER}/api/v1/mcp/s1/bad%20slug`, ISSUER), null);
  assert.equal(audienceCovers(pinned, ISSUER, "/api/v1/mcp/s1/pve-01"), true);
  assert.equal(audienceCovers(pinned, ISSUER, "/api/v1/mcp/s1/pve-01/sse"), true);
  assert.equal(audienceCovers(pinned, ISSUER, "/api/v1/mcp/s1/pve-01/messages"), true);
  assert.equal(audienceCovers(pinned, ISSUER, "/api/v1/mcp/s1"), false);
  assert.equal(audienceCovers(pinned, ISSUER, "/api/v1/mcp/s1/pve-02"), false);
  assert.equal(audienceCovers(pinned, ISSUER, "/api/v1/mcp/s2/pve-01"), false);
  assert.equal(audienceCovers(server, ISSUER, "/api/v1/mcp/s1/pve-01"), false);
  assert.equal(audienceCovers(server, ISSUER, "/api/v1/mcp/s1/default"), false);
  assert.equal(
    resourceMetadataUrl(ISSUER, { kind: "server", serverId: "s1", instance: "pve-01" }),
    `${ISSUER}/.well-known/oauth-protected-resource/api/v1/mcp/s1/pve-01`,
  );
});

test("the 401 challenge points to the endpoint's protected resource metadata", () => {
  assert.equal(resourceMetadataUrl(ISSUER, { kind: "server", serverId: "s1" }), `${ISSUER}/.well-known/oauth-protected-resource/api/v1/mcp/s1`);
  assert.equal(
    bearerChallenge(ISSUER, { kind: "system" }),
    `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/api/v1/mcpsys", scope="mcp"`,
  );
  assert.equal(
    bearerChallenge(ISSUER, { kind: "kb", storeId: "vs_1" }, { code: "invalid_token", description: 'access "token" expired' }),
    `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/api/v1/mcpkb/vs_1", scope="mcp", error="invalid_token", error_description="access token expired"`,
  );
});

test("metadata documents advertise PKCE S256, CIMD, the iss parameter, and this issuer", () => {
  const server = authorizationServerMetadata(ISSUER);
  assert.equal(server.issuer, ISSUER);
  assert.equal(server.authorization_endpoint, `${ISSUER}/oauth/authorize`);
  assert.equal(server.token_endpoint, `${ISSUER}/oauth/token`);
  assert.equal(server.registration_endpoint, `${ISSUER}/oauth/register`);
  assert.equal(server.revocation_endpoint, `${ISSUER}/oauth/revoke`);
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(server.response_types_supported, ["code"]);
  assert.equal(server.client_id_metadata_document_supported, true);
  assert.equal(server.authorization_response_iss_parameter_supported, true);
  assert.ok(server.token_endpoint_auth_methods_supported.includes("none"));
  const resource = protectedResourceMetadata(ISSUER, `${ISSUER}/api/v1/mcp/s1`);
  assert.equal(resource.resource, `${ISSUER}/api/v1/mcp/s1`);
  assert.deepEqual(resource.authorization_servers, [ISSUER]);
  assert.deepEqual(resource.bearer_methods_supported, ["header"]);
  assert.ok(!resource.scopes_supported.includes("offline_access"));
});

test("redirect URIs allow https, loopback http on any port, and app schemes, never dangerous ones", () => {
  assert.equal(redirectKind("https://claude.ai/api/mcp/auth_callback"), "https");
  assert.equal(redirectKind("http://localhost:33418/callback"), "loopback");
  assert.equal(redirectKind("http://127.0.0.1/callback"), "loopback");
  assert.equal(redirectKind("http://[::1]:8080/cb"), "loopback");
  assert.equal(redirectKind("cursor://anysphere.cursor-mcp/oauth/callback"), "app");
  assert.equal(redirectKind("com.example.app:/oauth"), "app");
  for (const bad of [
    "http://example.com/callback",
    "http://localhost.evil.com/cb",
    "http://127.0.0.1.evil.com/cb",
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,hi",
    "file:///etc/passwd",
    "vbscript:x",
    "https://user:pass@example.com/cb",
    "https://example.com/cb#frag",
    "https://example.com/c b",
    "https://example.com/cb\n",
    "relative/path",
    "",
  ]) {
    assert.equal(redirectKind(bad), null, bad);
  }
});

test("redirect matching is exact except for the loopback port", () => {
  const registered = ["http://127.0.0.1/callback", "https://app.example.com/cb", "http://localhost:3000/cb?x=1"];
  assert.equal(redirectUriMatches(registered, "https://app.example.com/cb"), true);
  assert.equal(redirectUriMatches(registered, "https://app.example.com/cb/"), false);
  assert.equal(redirectUriMatches(registered, "https://app.example.com/cb?next=evil"), false);
  assert.equal(redirectUriMatches(registered, "http://127.0.0.1:49152/callback"), true);
  assert.equal(redirectUriMatches(registered, "http://127.0.0.1:49152/other"), false);
  assert.equal(redirectUriMatches(registered, "http://localhost:49152/callback"), false);
  assert.equal(redirectUriMatches(registered, "http://localhost:9999/cb?x=1"), true);
  assert.equal(redirectUriMatches(registered, "http://localhost:9999/cb?x=2"), false);
  assert.equal(chooseRedirectUri(["https://only.example.com/cb"], ""), "https://only.example.com/cb");
  assert.equal(chooseRedirectUri(registered, ""), null);
  assert.equal(chooseRedirectUri(registered, "https://evil.example.com/cb"), null);
});

test("redirects carry their query parameters and describe their target", () => {
  assert.equal(
    withQuery("http://127.0.0.1:5000/cb?keep=1", { code: "abc", state: "s t", iss: ISSUER, empty: "" }),
    "http://127.0.0.1:5000/cb?keep=1&code=abc&state=s+t&iss=https%3A%2F%2Fhub.example.com",
  );
  assert.match(
    withQuery("cursor://anysphere.cursor-mcp/oauth/callback", { code: "c" }),
    /^cursor:\/\/anysphere\.cursor-mcp\/oauth\/callback\?code=c$/,
  );
  assert.deepEqual(redirectDisplay("http://localhost:4000/cb"), { host: "localhost:4000", scheme: "http", loopback: true });
  assert.deepEqual(redirectDisplay("cursor://anysphere.cursor-mcp/cb"), { host: "anysphere.cursor-mcp", scheme: "cursor", loopback: false });
});

test("PKCE accepts only S256 challenges and the matching verifier", () => {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  assert.equal(validChallenge(challenge), true);
  assert.equal(verifierMatches(verifier, challenge), true);
  assert.equal(verifierMatches(`${verifier}x`, challenge), false);
  assert.equal(verifierMatches(verifier, verifier.slice(0, 43)), false);
  assert.equal(verifierMatches("short", challenge), false);
  assert.equal(verifierMatches("a".repeat(129), challenge), false);
  assert.equal(validChallenge("plain-challenge"), false);
  assert.equal(validChallenge(`${challenge}=`), false);
});

test("opaque tokens carry distinct prefixes", () => {
  const access = newAccessToken();
  const refresh = newRefreshToken();
  const code = newAuthorizationCode();
  assert.match(access, /^lho_at_[A-Za-z0-9_-]{43}$/);
  assert.equal(isAccessToken(access), true);
  assert.equal(isRefreshToken(access), false);
  assert.equal(isRefreshToken(refresh), true);
  assert.equal(isAuthorizationCode(code), true);
  assert.equal(isOAuthToken(access) && isOAuthToken(refresh), true);
  assert.equal(isOAuthToken("sk-hub-123"), false);
  assert.notEqual(newAccessToken(), access);
});

test("client registration metadata is validated and cleaned", () => {
  const parsed = parseClientMetadata(
    {
      client_name: " Claude\u202e Code\u0007 ",
      redirect_uris: ["http://localhost:1234/callback", "http://localhost:1234/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      logo_uri: "javascript:alert(1)",
      client_uri: "https://claude.ai",
    },
    "registered",
  );
  assert.equal(parsed.name, "Claude Code");
  assert.deepEqual(parsed.redirectUris, ["http://localhost:1234/callback"]);
  assert.equal(parsed.logoUri, "");
  assert.equal(parsed.uri, "https://claude.ai/");
  assert.equal(parsed.tokenAuthMethod, "none");
  assert.equal(parseClientMetadata({ redirect_uris: ["https://a.example/cb"] }, "registered").tokenAuthMethod, "none");
  assert.equal(
    parseClientMetadata({ redirect_uris: ["https://a.example/cb"], token_endpoint_auth_method: "client_secret_basic" }, "registered")
      .tokenAuthMethod,
    "client_secret_basic",
  );
  assert.throws(() => parseClientMetadata({ redirect_uris: [] }, "registered"), oauthFailure("invalid_redirect_uri"));
  assert.throws(() => parseClientMetadata({ redirect_uris: ["http://evil.example/cb"] }, "registered"), oauthFailure("invalid_redirect_uri"));
  assert.throws(() => parseClientMetadata({ redirect_uris: "https://a.example/cb" }, "registered"), oauthFailure("invalid_client_metadata"));
  assert.throws(
    () => parseClientMetadata({ redirect_uris: ["https://a.example/cb"], grant_types: ["client_credentials"] }, "registered"),
    oauthFailure("invalid_client_metadata"),
  );
  assert.throws(
    () => parseClientMetadata({ redirect_uris: ["https://a.example/cb"], response_types: ["token"] }, "registered"),
    oauthFailure("invalid_client_metadata"),
  );
  assert.throws(() => parseClientMetadata([], "registered"), oauthFailure("invalid_client_metadata"));
});

test("client ID metadata documents need a name, no secret method, and a safe https URL", () => {
  assert.throws(() => parseClientMetadata({ redirect_uris: ["https://a.example/cb"] }, "metadata"), oauthFailure("invalid_client_metadata"));
  assert.throws(
    () =>
      parseClientMetadata(
        { client_name: "App", redirect_uris: ["https://a.example/cb"], token_endpoint_auth_method: "client_secret_post" },
        "metadata",
      ),
    oauthFailure("invalid_client_metadata"),
  );
  assert.equal(isMetadataClientId("https://claude.ai/oauth/claude-code-client-metadata"), true);
  for (const bad of [
    "https://claude.ai",
    "https://claude.ai/",
    "http://claude.ai/client.json",
    "https://user@claude.ai/client.json",
    "https://claude.ai/client.json#x",
    "https://claude.ai/a/../client.json",
    "https://127.0.0.1/client.json",
    "https://10.0.0.5/client.json",
    "https://localhost/client.json",
    "https://169.254.169.254/latest/meta-data",
    "lho_client_abc",
  ]) {
    assert.equal(isMetadataClientId(bad), false, bad);
  }
});

test("client credentials come from the form or HTTP Basic, never both", () => {
  const form = (fields: Record<string, string>) => new URLSearchParams(fields);
  const req = (authorization?: string) =>
    new Request("https://hub.example.com/oauth/token", { method: "POST", headers: authorization ? { authorization } : {} });
  assert.deepEqual(clientCredentials(req(), form({ client_id: "c1" })), { clientId: "c1", secret: "", method: "none" });
  assert.deepEqual(clientCredentials(req(), form({ client_id: "c1", client_secret: "s" })), {
    clientId: "c1",
    secret: "s",
    method: "client_secret_post",
  });
  const basic = `Basic ${Buffer.from("c%3A1:p%40ss").toString("base64")}`;
  assert.deepEqual(clientCredentials(req(basic), form({})), { clientId: "c:1", secret: "p@ss", method: "client_secret_basic" });
  assert.throws(() => clientCredentials(req(basic), form({ client_secret: "x" })), oauthFailure("invalid_request"));
  assert.throws(() => clientCredentials(req(basic), form({ client_id: "other" })), oauthFailure("invalid_client"));
  assert.throws(() => clientCredentials(req(), form({})), oauthFailure("invalid_client"));
  assert.throws(() => clientCredentials(req(), new URLSearchParams("client_id=a&client_id=b")), oauthFailure("invalid_request"));
});

test("token requests read form bodies and refuse other media types", async () => {
  const post = (body: string, type: string) =>
    new Request("https://hub.example.com/oauth/token", { method: "POST", headers: { "content-type": type }, body });
  const params = await readParams(post("grant_type=refresh_token&refresh_token=x", "application/x-www-form-urlencoded;charset=UTF-8"));
  assert.equal(params.get("grant_type"), "refresh_token");
  assert.equal((await readParams(post('{"token":"t"}', "application/json"))).get("token"), "t");
  await assert.rejects(readParams(post("x", "text/plain")), oauthFailure("invalid_request"));
  await assert.rejects(readParams(post("{", "application/json")), oauthFailure("invalid_request"));
});
