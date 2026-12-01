import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { pkceChallenge } from "@/lib/crypto";
import { authenticateBearer } from "@/lib/gateway/access/principal";
import { GateError } from "@/lib/gateway/errors";
import { answerMcp } from "@/lib/mcp/endpoint";
import {
  isAccessToken,
  isOAuthToken,
  parseScopes,
  resourceForPath,
  resourceMetadataUrl,
  resourceOf,
  scopeString,
  scopesOf,
} from "@/lib/oauth/config";
import { isMetadataClientId } from "@/lib/oauth/clients";
import { OAuthError } from "@/lib/oauth/errors";
import { bearerChallengeHeader, requireToolScope } from "@/lib/oauth/mcp-gate";
import { authorizationServerMetadata, protectedResourceMetadata } from "@/lib/oauth/metadata";
import { redirectHost, redirectKind, redirectMatches, validRedirectUri, withParams } from "@/lib/oauth/redirect-uri";
import { normalizeOAuthSettings } from "@/lib/oauth/settings";
import { basicClientId, newToken, requestClientId } from "@/lib/oauth/tokens";
import { clientMetadataSchema } from "@/schemas/oauth";
import type { McpEndpointTools } from "@/lib/mcp/endpoint";
import type { Principal } from "@/types/gateway";

const BASE = "https://hub.example";

test("authorization server metadata names every endpoint under the configured app URL", () => {
  const doc = authorizationServerMetadata({ enabled: true, registration: true }, `${BASE}/`);
  assert.equal(doc.issuer, BASE);
  assert.equal(doc.authorization_endpoint, `${BASE}/oauth/authorize`);
  assert.equal(doc.token_endpoint, `${BASE}/oauth/token`);
  assert.equal(doc.registration_endpoint, `${BASE}/oauth/register`);
  assert.equal(doc.revocation_endpoint, `${BASE}/oauth/revoke`);
  assert.deepEqual(doc.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(doc.grant_types_supported, ["authorization_code", "refresh_token"]);
  assert.deepEqual(doc.token_endpoint_auth_methods_supported, ["none"]);
  assert.deepEqual(doc.response_types_supported, ["code"]);
  assert.equal(doc.client_id_metadata_document_supported, true);
  assert.equal(doc.authorization_response_iss_parameter_supported, true);
  assert.deepEqual(doc.scopes_supported, ["mcp:read", "mcp:write"]);
  assert.equal("registration_endpoint" in authorizationServerMetadata({ enabled: true, registration: false }, BASE), false);
});

test("protected resource metadata binds each MCP endpoint to the hub as its authorization server", () => {
  assert.deepEqual(protectedResourceMetadata("hub", BASE), {
    resource: `${BASE}/api/v1/mcp`,
    authorization_servers: [BASE],
    scopes_supported: ["mcp:read", "mcp:write"],
    bearer_methods_supported: ["header"],
    resource_name: "LLM Hub MCP",
    resource_documentation: `${BASE}/developer?tab=connect&mode=mcp`,
  });
  assert.equal(protectedResourceMetadata("integrations", BASE).resource, `${BASE}/api/v1/integrations/mcp`);
  assert.equal(resourceMetadataUrl("hub", BASE), `${BASE}/.well-known/oauth-protected-resource/api/v1/mcp`);
  assert.equal(resourceMetadataUrl("integrations", BASE), `${BASE}/.well-known/oauth-protected-resource/api/v1/integrations/mcp`);
  assert.equal(resourceForPath("api/v1/mcp"), "hub");
  assert.equal(resourceForPath("/api/v1/integrations/mcp/"), "integrations");
  assert.equal(resourceForPath("api/v1/chat/completions"), null);
  assert.equal(resourceOf(`${BASE}/api/v1/mcp/`, BASE), "hub");
  assert.equal(resourceOf(`${BASE}/api/v1/mcp/sse`, BASE), null);
  assert.equal(resourceOf("https://evil.example/api/v1/mcp", BASE), null);
});

test("redirect URIs are https, loopback http, or registered private-use schemes", () => {
  for (const uri of [
    "https://claude.ai/api/mcp/auth_callback",
    "http://127.0.0.1:33418/callback",
    "http://localhost:6274/oauth/callback",
    "http://[::1]:8080/cb",
    "cursor://anysphere.cursor-retrieval/oauth/callback",
    "com.example.app:/oauth2redirect",
  ]) {
    assert.equal(validRedirectUri(uri), true, uri);
  }
  for (const uri of [
    "http://example.com/callback",
    "http://10.0.0.5/callback",
    "https://user:pass@example.com/cb",
    "https://example.com/cb#fragment",
    "javascript:alert(1)",
    "data:text/html,hi",
    "file:///etc/passwd",
    "https://exa mple.com/cb",
    "https://example.com/\ncb",
    "",
    `https://example.com/${"a".repeat(2100)}`,
  ]) {
    assert.equal(validRedirectUri(uri), false, uri);
  }
  assert.equal(redirectKind("http://127.0.0.1:1/x"), "loopback");
  assert.equal(redirectKind("https://a.example/x"), "https");
  assert.equal(redirectKind("vscode://callback"), "private");
});

test("redirect matching is exact except for the port of loopback addresses", () => {
  const registered = ["http://127.0.0.1:3000/callback", "https://app.example/cb", "cursor://anysphere.cursor-retrieval/oauth/callback"];
  assert.equal(redirectMatches(registered, "http://127.0.0.1:51234/callback"), true);
  assert.equal(redirectMatches(registered, "http://127.0.0.1/callback"), true);
  assert.equal(redirectMatches(registered, "http://127.0.0.1:51234/other"), false);
  assert.equal(redirectMatches(registered, "http://localhost:3000/callback"), false);
  assert.equal(redirectMatches(registered, "https://app.example/cb"), true);
  assert.equal(redirectMatches(registered, "https://app.example/cb/"), false);
  assert.equal(redirectMatches(registered, "https://app.example:8443/cb"), false);
  assert.equal(redirectMatches(registered, "https://app.example/cb?x=1"), false);
  assert.equal(redirectMatches(registered, "cursor://anysphere.cursor-retrieval/oauth/callback"), true);
  assert.equal(redirectMatches(registered, "cursor://anysphere.cursor-retrieval/oauth/other"), false);
  assert.equal(redirectHost("https://Claude.AI/api/cb"), "claude.ai");
  assert.equal(redirectHost("cursor://anysphere.cursor-retrieval/x"), "cursor://anysphere.cursor-retrieval");
  const answered = new URL(withParams("https://app.example/cb?keep=1", { code: "c", state: "", iss: BASE }));
  assert.equal(answered.searchParams.get("keep"), "1");
  assert.equal(answered.searchParams.has("state"), false);
  assert.equal(answered.searchParams.get("iss"), BASE);
});

test("PKCE uses SHA-256 in base64url without padding", () => {
  const verifier = "a".repeat(43);
  assert.equal(pkceChallenge(verifier), createHash("sha256").update(verifier).digest("base64url"));
  assert.match(pkceChallenge(verifier), /^[A-Za-z0-9_-]{43}$/);
});

test("scopes parse to the known set and default to everything", () => {
  assert.deepEqual(parseScopes(""), ["mcp:read", "mcp:write"]);
  assert.deepEqual(parseScopes("mcp:write mcp:read mcp:read"), ["mcp:read", "mcp:write"]);
  assert.deepEqual(parseScopes("mcp:read"), ["mcp:read"]);
  assert.equal(parseScopes("mcp:read admin"), null);
  assert.equal(scopeString(["mcp:write", "mcp:read", "other"]), "mcp:read mcp:write");
  assert.deepEqual(scopesOf("mcp:read  something"), ["mcp:read"]);
});

test("tokens carry recognizable prefixes and 256 bits of randomness", () => {
  const access = newToken("lha_");
  assert.match(access, /^lha_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(newToken("lha_"), access);
  assert.equal(isAccessToken(access), true);
  assert.equal(isOAuthToken("lhr_abc"), true);
  assert.equal(isOAuthToken("sk-hub-abc"), false);
  assert.equal(isAccessToken("lhr_abc"), false);
});

test("public clients identify with client_id in the body or Basic, never with a secret", () => {
  const basic = (value: string) => new Headers({ authorization: `Basic ${Buffer.from(value).toString("base64")}` });
  assert.equal(requestClientId(new URLSearchParams({ client_id: "mcp_a" }), new Headers()), "mcp_a");
  assert.equal(requestClientId(new URLSearchParams(), basic("mcp_b:")), "mcp_b");
  assert.equal(basicClientId(basic("https%3A%2F%2Fapp.example%2Fc.json:").get("authorization")), "https://app.example/c.json");
  assert.equal(basicClientId(null), null);
  const rejects = (form: URLSearchParams, headers = new Headers(), code = "invalid_client") =>
    assert.throws(() => requestClientId(form, headers), (err) => err instanceof OAuthError && err.code === code);
  rejects(new URLSearchParams());
  rejects(new URLSearchParams({ client_id: "a", client_secret: "s" }));
  rejects(new URLSearchParams({ client_id: "a" }), basic("b:"), "invalid_request");
  rejects(new URLSearchParams([["client_id", "a"], ["client_id", "b"]]), new Headers(), "invalid_request");
  rejects(new URLSearchParams(), new Headers({ authorization: "Bearer x" }));
});

test("metadata document client ids are https URLs with a path", () => {
  assert.equal(isMetadataClientId("https://app.example/oauth/client.json"), true);
  assert.equal(isMetadataClientId("https://app.example/"), false);
  assert.equal(isMetadataClientId("http://app.example/client.json"), false);
  assert.equal(isMetadataClientId("https://app.example/c.json#x"), false);
  assert.equal(isMetadataClientId("mcp_abc"), false);
});

test("client registration metadata needs valid redirect URIs", () => {
  assert.equal(clientMetadataSchema.safeParse({ redirect_uris: ["https://a.example/cb"] }).success, true);
  assert.equal(clientMetadataSchema.safeParse({ redirect_uris: [] }).success, false);
  assert.equal(clientMetadataSchema.safeParse({ redirect_uris: ["http://a.example/cb"] }).success, false);
  assert.equal(clientMetadataSchema.safeParse({ redirect_uris: ["https://a.example/cb"], logo_uri: "http://x" }).success, false);
  assert.equal(clientMetadataSchema.safeParse({ redirect_uris: Array(11).fill("https://a.example/cb") }).success, false);
});

test("WWW-Authenticate challenges point at the resource metadata and name the failure", () => {
  const base = { resource: "hub" as const, base: BASE };
  assert.equal(
    bearerChallengeHeader({ ...base, status: 401, presented: false, failure: null }),
    `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/api/v1/mcp", scope="mcp:read mcp:write"`,
  );
  assert.equal(
    bearerChallengeHeader({ ...base, status: 401, presented: true, failure: new GateError(401, "invalid_token", "expired") }),
    `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/api/v1/mcp", scope="mcp:read mcp:write", error="invalid_token"`,
  );
  assert.equal(
    bearerChallengeHeader({ ...base, status: 403, presented: true, failure: new GateError(403, "insufficient_scope", 'needs "write"') }),
    `Bearer error="insufficient_scope", scope="mcp:read mcp:write", resource_metadata="${BASE}/.well-known/oauth-protected-resource/api/v1/mcp", error_description="needs write"`,
  );
  assert.equal(bearerChallengeHeader({ ...base, status: 403, presented: true, failure: new GateError(403, "key_paused", "x") }), null);
});

test("write tools need the mcp:write scope only for OAuth callers", () => {
  const principal = (scopes: ("mcp:read" | "mcp:write")[] | null): Principal => ({
    actor: "k",
    teamId: "",
    orgId: "",
    userId: "",
    memberId: "",
    models: [],
    routeLimits: {},
    ...(scopes ? { connectedApp: { clientId: "c", grantId: "g", scopes } } : {}),
  });
  assert.doesNotThrow(() => requireToolScope(principal(null), false));
  assert.doesNotThrow(() => requireToolScope(principal(["mcp:read"]), true));
  assert.doesNotThrow(() => requireToolScope(principal(["mcp:read", "mcp:write"]), false));
  assert.throws(() => requireToolScope(principal(["mcp:read"]), false), (err) => err instanceof GateError && err.code === "insufficient_scope" && err.status === 403);
});

test("an insufficient scope escapes the JSON-RPC envelope so the route can answer 403", async () => {
  const tools: McpEndpointTools = {
    info: { name: "t", version: "1" },
    async list() {
      return [];
    },
    async call() {
      throw new GateError(403, "insufficient_scope", "this tool needs the mcp:write scope");
    },
  };
  await assert.rejects(
    answerMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x" } }, new Headers(), tools, AbortSignal.timeout(1000)),
    (err) => err instanceof GateError && err.code === "insufficient_scope",
  );
  const other: McpEndpointTools = { ...tools, async call() { throw new GateError(403, "permission_denied", "no"); } };
  const reply = await answerMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x" } }, new Headers(), other, AbortSignal.timeout(1000));
  assert.equal(reply.status, 200);
});

test("OAuth tokens are refused outside the MCP endpoints before any lookup", async () => {
  for (const token of ["lha_abc", "lhr_abc"]) {
    await assert.rejects(authenticateBearer(token), (err) => err instanceof GateError && err.status === 401 && /MCP endpoints/.test(err.message));
  }
});

test("stored OAuth settings fall back to the defaults field by field", () => {
  assert.deepEqual(normalizeOAuthSettings(null), { enabled: true, registration: true });
  assert.deepEqual(normalizeOAuthSettings({ enabled: false }), { enabled: false, registration: true });
  assert.deepEqual(normalizeOAuthSettings({ enabled: "no", registration: false }), { enabled: true, registration: false });
});
