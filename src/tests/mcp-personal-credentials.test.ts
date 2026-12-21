import { recordedDb, type DbCall } from "./support/recorded-db";
import { sessionRow, signedIn } from "./support/console-session";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { open, seal } from "@/lib/crypto";
import { authHeaders, hostedAuth, loginTarget } from "@/lib/mcp/auth";
import { loginTargetKey } from "@/lib/mcp/oauth-login-store";
import { savePersonalMcpCredential } from "@/lib/mcp/personal-credentials";
import { chainOf } from "@/lib/mcp/resolve";
import { startPersonalMcpOAuth } from "@/lib/mcp/server-oauth";
import { loadMcpServers } from "@/lib/mcp/toolset";
import { memoKey } from "@/lib/mcp/upstream";
import { connectedOrgsOf, personalStateOf } from "@/app/(app)/mcp/_components/server-view";
import { mcpPersonalCredentialSchema, mcpServerInputSchema } from "@/schemas/mcp";
import type { Principal } from "@/types/gateway";
import type { McpChain, McpServerRecord, McpServerView } from "@/types/mcp";

const SAMPLE_TOOL = {
  name: "list_issues",
  title: "List issues",
  description: "List issues",
  inputSchema: { type: "object" },
  action: "read",
};

function baseServerRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "srv1",
    name: "GitHub",
    description: "",
    url: "https://mcp.example.com/mcp",
    authType: "bearer",
    authHeader: "",
    authSecret: "",
    oauthGrant: "authorization_code",
    oauthClientId: "",
    oauthScopes: "",
    transport: "streamable_http",
    protocolVersion: "2026-07-28",
    kind: "remote",
    spec: {},
    internal: false,
    enabled: true,
    global: true,
    globalAccess: "all",
    template: false,
    credentialMode: "person",
    credentialFallback: "none",
    toolsRestricted: false,
    allowedTools: [],
    tools: [SAMPLE_TOOL],
    toolActions: {},
    oauthLogin: null,
    installations: [],
    userCredentials: [],
    assignments: [],
    refreshedAt: null,
    lastError: "",
    updatedAt: new Date(),
    ...overrides,
  };
}

function includeWhere(call: DbCall, relation: string): unknown {
  const step = call.steps.find((item) => item.method === "include" && item.args[0] === relation);
  const inner = step?.args[1] as { steps?: { method: string; args: unknown[] }[] } | undefined;
  return inner?.steps?.find((item) => item.method === "where")?.args[0];
}

test("chainOf carries userId for self and internal keys and clears userId for member and project keys", () => {
  const base = {
    actor: "key",
    teamId: "team1",
    orgId: "org1",
    userId: "user1",
    memberId: "",
    models: [],
    routeLimits: {},
  };
  const selfPrincipal = {
    ...base,
    key: { token_id: "k1", project_id: "", kind: "mcp", mcp_server_ids: ["srv1"] },
  } as unknown as Principal;
  assert.equal(chainOf(selfPrincipal).userId, "user1");

  const memberPrincipal = {
    ...base,
    memberId: "mem1",
    key: { token_id: "k2", project_id: "", kind: "api", mcp_server_ids: [] },
  } as unknown as Principal;
  assert.equal(chainOf(memberPrincipal).userId, undefined);
  assert.equal(chainOf(memberPrincipal).memberId, "mem1");

  const projectPrincipal = {
    ...base,
    key: { token_id: "k3", project_id: "proj1", kind: "api", mcp_server_ids: [] },
  } as unknown as Principal;
  assert.equal(chainOf(projectPrincipal).userId, undefined);
  assert.equal(chainOf(projectPrincipal).projectId, "proj1");
});

test("memoKey and loginTargetKey isolate per-credential and per-installation keys", () => {
  const base = { id: "srv1", url: "https://mcp.example.com/mcp" } as McpServerRecord;
  const serverKey = memoKey(base);
  const instA = memoKey({ ...base, installationId: "inst-a" });
  const credA = memoKey({ ...base, credentialId: "cred-a" });
  const credB = memoKey({ ...base, credentialId: "cred-b" });
  assert.equal(new Set([serverKey, instA, credA, credB]).size, 4);

  const tServer = loginTarget(base);
  const tInst = loginTarget({ ...base, installationId: "inst-a" });
  const tCredA = loginTarget({ ...base, credentialId: "cred-a" });
  const tCredB = loginTarget({ ...base, credentialId: "cred-b" });
  assert.deepEqual(tCredA, { serverId: "srv1", credentialId: "cred-a" });
  assert.equal(new Set([loginTargetKey(tServer), loginTargetKey(tInst), loginTargetKey(tCredA), loginTargetKey(tCredB)]).size, 4);
  const sealedSecret = seal("tok");
  for (const unsafe of ["__proto__", "constructor", "prototype"]) {
    assert.deepEqual(authHeaders({ authType: "header", authHeader: unsafe, authSecret: sealedSecret }), {});
    assert.deepEqual(hostedAuth({ authType: "query", authHeader: unsafe, authSecret: sealedSecret }), { headers: {}, query: {} });
  }
  assert.deepEqual(authHeaders({ authType: "header", authHeader: "X-Api-Key", authSecret: sealedSecret }), { "X-Api-Key": "tok" });
  assert.deepEqual(hostedAuth({ authType: "query", authHeader: "api_key", authSecret: sealedSecret }), {
    headers: {},
    query: { api_key: "tok" },
  });
});

test("loadMcpServers resolves personal static and OAuth credentials, enforces fail-closed default, and isolates users", async () => {
  const userACred = {
    id: "cred-a",
    instanceKey: "",
    userId: "user-a",
    memberId: null,
    authType: "bearer",
    authHeader: "",
    authSecret: seal("secret-a"),
    oauthLogin: null,
  };
  const userBCred = {
    id: "cred-b",
    instanceKey: "",
    userId: "user-b",
    memberId: null,
    authType: "bearer",
    authHeader: "",
    authSecret: seal("secret-b"),
    oauthLogin: null,
  };
  const allCreds = [userACred, userBCred];

  const setupCredServer = (overrides: Record<string, unknown> = {}) => {
    recordedDb.reset({
      McpServer: {
        first: () => ({ id: "srv1" }),
        all: (call) => {
          const where = includeWhere(call, "userCredentials") as { userId?: string; memberId?: string; id?: string } | undefined;
          const matching = allCreds.filter((cred) => {
            if (where?.memberId) return cred.memberId === where.memberId;
            if (where?.userId) return cred.userId === where.userId;
            return false;
          });
          return [baseServerRow({ ...overrides, userCredentials: matching })];
        },
      },
    });
  };

  setupCredServer();
  const chainA: McpChain = { orgId: "org1", teamId: "", projectId: "", memberId: "", keyId: "k-a", userId: "user-a" };
  const chainB: McpChain = { orgId: "org1", teamId: "", projectId: "", memberId: "", keyId: "k-b", userId: "user-b" };
  const chainC: McpChain = { orgId: "org1", teamId: "", projectId: "", memberId: "", keyId: "k-c", userId: "user-c" };
  const projectChain: McpChain = { orgId: "org1", teamId: "", projectId: "proj1", memberId: "", keyId: "k-p", userId: "user-a" };

  const resA = await loadMcpServers(chainA);
  const resB = await loadMcpServers(chainB);
  const resC = await loadMcpServers(chainC);
  const resProject = await loadMcpServers(projectChain);

  assert.equal(resA.servers.length, 1);
  assert.equal(resA.records.get("srv1")?.credentialId, "cred-a");
  assert.equal(open(resA.records.get("srv1")!.authSecret), "secret-a");

  assert.equal(resB.servers.length, 1);
  assert.equal(resB.records.get("srv1")?.credentialId, "cred-b");
  assert.equal(open(resB.records.get("srv1")!.authSecret), "secret-b");

  assert.equal(resC.servers.length, 0);
  assert.equal(resProject.servers.length, 0);

  recordedDb.reset({
    McpServer: {
      first: () => ({ id: "srv1" }),
      all: () => [
        baseServerRow({
          authType: "oauth",
          userCredentials: [
            { id: "cred-oauth", instanceKey: "", authType: "oauth", authHeader: "", authSecret: "", oauthLogin: { status: "active" } },
          ],
        }),
      ],
    },
  });
  const oauthActive = await loadMcpServers(chainA);
  assert.equal(oauthActive.servers.length, 1);
  assert.equal(oauthActive.records.get("srv1")?.credentialId, "cred-oauth");
  assert.equal(oauthActive.records.get("srv1")?.authType, "oauth");

  recordedDb.reset({
    McpServer: {
      first: () => ({ id: "srv1" }),
      all: () => [
        baseServerRow({
          authType: "oauth",
          userCredentials: [
            { id: "cred-oauth", instanceKey: "", authType: "oauth", authHeader: "", authSecret: "", oauthLogin: { status: "expired" } },
          ],
        }),
      ],
    },
  });
  assert.equal((await loadMcpServers(chainA)).servers.length, 0);
});

test("loadMcpServers respects explicit company and shared fallbacks and applies static remote installations", async () => {
  const chain: McpChain = { orgId: "org1", teamId: "", projectId: "", memberId: "", keyId: "k1", userId: "user-none" };

  recordedDb.reset({
    McpServer: {
      first: () => ({ id: "srv1" }),
      all: () => [
        baseServerRow({
          credentialMode: "person",
          credentialFallback: "company",
          template: true,
          installations: [
            {
              id: "inst-1",
              orgId: "org1",
              name: "Company",
              slug: "company",
              enabled: true,
              baseUrl: "https://co.example.com/mcp",
              authType: "header",
              authHeader: "X-Company-Key",
              authSecret: seal("co-secret"),
              oauthLogin: null,
            },
          ],
          userCredentials: [],
        }),
      ],
    },
  });
  const companyFallback = await loadMcpServers(chain);
  assert.equal(companyFallback.servers.length, 1);
  assert.equal(companyFallback.records.get("srv1")?.url, "https://co.example.com/mcp");
  assert.equal(companyFallback.records.get("srv1")?.authType, "header");
  assert.equal(companyFallback.records.get("srv1")?.authHeader, "X-Company-Key");
  assert.equal(open(companyFallback.records.get("srv1")!.authSecret), "co-secret");
  assert.equal(companyFallback.records.get("srv1")?.installationId, "inst-1");

  recordedDb.reset({
    McpServer: {
      first: () => ({ id: "srv1" }),
      all: () => [
        baseServerRow({
          credentialMode: "person",
          credentialFallback: "shared",
          authType: "bearer",
          authSecret: seal("shared-secret"),
          userCredentials: [],
        }),
      ],
    },
  });
  const sharedFallback = await loadMcpServers(chain);
  assert.equal(sharedFallback.servers.length, 1);
  assert.equal(open(sharedFallback.records.get("srv1")!.authSecret), "shared-secret");

  recordedDb.reset({
    McpServer: {
      first: () => ({ id: "srv1" }),
      all: () => [
        baseServerRow({
          credentialMode: "company",
          template: true,
          kind: "remote",
          installations: [
            {
              id: "inst-remote",
              orgId: "org1",
              name: "Company",
              slug: "company",
              enabled: true,
              baseUrl: "https://remote-co.example.com/mcp",
              authType: "bearer",
              authHeader: "",
              authSecret: seal("remote-co-secret"),
              oauthLogin: null,
            },
          ],
        }),
      ],
    },
  });
  const remoteStaticInstall = await loadMcpServers(chain);
  assert.equal(remoteStaticInstall.servers.length, 1);
  assert.equal(remoteStaticInstall.records.get("srv1")?.url, "https://remote-co.example.com/mcp");
  assert.equal(remoteStaticInstall.records.get("srv1")?.installationId, "inst-remote");
  assert.equal(open(remoteStaticInstall.records.get("srv1")!.authSecret), "remote-co-secret");
});

test("savePersonalMcpCredential and startPersonalMcpOAuth reject empty permissions before DB access and reject non-person servers", async () => {
  await signedIn();
  recordedDb.reset({ Session: { first: () => sessionRow([]) } });
  await assert.rejects(
    savePersonalMcpCredential({ serverId: "srv1", enabled: true, authType: "bearer", authHeader: "", secret: "tok" }),
    /FORBIDDEN/,
  );
  assert.deepEqual(
    recordedDb.calls.filter((call) => call.model !== "Session").map((call) => `${call.model}.${call.method}`),
    [],
  );

  await signedIn();
  recordedDb.reset({ Session: { first: () => sessionRow([]) } });
  await assert.rejects(startPersonalMcpOAuth("srv1"), /FORBIDDEN/);
  assert.deepEqual(
    recordedDb.calls.filter((call) => call.model !== "Session").map((call) => `${call.model}.${call.method}`),
    [],
  );

  await signedIn();
  recordedDb.reset({
    Session: { first: () => sessionRow(["mcp:connect"]) },
    McpServer: { first: () => baseServerRow({ credentialMode: "shared", template: false }) },
  });
  await assert.rejects(
    savePersonalMcpCredential({ serverId: "srv1", enabled: true, authType: "bearer", authHeader: "", secret: "tok" }),
    /MCP_PERSONAL_NOT_ALLOWED/,
  );

  await signedIn();
  recordedDb.reset({
    Session: { first: () => sessionRow(["mcp:connect"]) },
    McpServer: { first: () => baseServerRow({ credentialMode: "company", template: true, authType: "oauth" }) },
  });
  await assert.rejects(startPersonalMcpOAuth("srv1"), /MCP_PERSONAL_NOT_ALLOWED/);
});

test("schemas reject client_credentials with person mode and view helpers recognize OAuth installations and personal states", () => {
  const baseInput = {
    name: "Linear",
    description: "",
    url: "https://mcp.linear.app/mcp",
    authType: "oauth",
    authHeader: "",
    secret: "",
    clearSecret: false,
    oauthGrant: "client_credentials",
    oauthClientId: "cid",
    oauthScopes: "",
    internal: false,
    enabled: true,
    credentialMode: "person",
    credentialFallback: "none",
    toolsRestricted: false,
    allowedTools: [],
  };
  assert.equal(mcpServerInputSchema.safeParse(baseInput).success, false);
  assert.equal(mcpServerInputSchema.safeParse({ ...baseInput, oauthGrant: "authorization_code" }).success, true);
  assert.equal(mcpPersonalCredentialSchema.safeParse({ serverId: "srv1", authType: "bearer", secret: "pat-123" }).success, true);
  assert.equal(mcpPersonalCredentialSchema.safeParse({ serverId: "srv1", authType: "oauth", secret: "" }).success, false);

  const server = {
    credentialMode: "person",
    installations: [
      {
        id: "i1",
        orgId: "org1",
        orgLabel: "Acme",
        enabled: true,
        baseUrl: "",
        authType: "oauth",
        authHeader: "",
        hasSecret: false,
        oauth: { status: "active", scope: "", needsScope: "", expiresAt: null, connectedAt: "2026-01-01T00:00:00Z" },
        lastError: "",
        checkedAt: null,
      },
      {
        id: "i2",
        orgId: "org2",
        orgLabel: "Beta",
        enabled: true,
        baseUrl: "",
        authType: "oauth",
        authHeader: "",
        hasSecret: false,
        oauth: { status: "expired", scope: "", needsScope: "", expiresAt: null, connectedAt: "2026-01-01T00:00:00Z" },
        lastError: "",
        checkedAt: null,
      },
    ],
    myCredential: null,
  } as unknown as McpServerView;
  assert.deepEqual(connectedOrgsOf(server), ["org1"]);
  assert.equal(personalStateOf(server), "required");
  assert.equal(
    personalStateOf({
      ...server,
      myCredential: {
        id: "c1",
        authType: "oauth",
        authHeader: "",
        hasSecret: false,
        enabled: true,
        oauth: { status: "active", scope: "read", needsScope: "write", expiresAt: null, connectedAt: "2026-01-01T00:00:00Z" },
        lastError: "",
        checkedAt: null,
      },
    }),
    "more_access",
  );
  assert.equal(
    personalStateOf({
      ...server,
      myCredential: {
        id: "c1",
        authType: "oauth",
        authHeader: "",
        hasSecret: false,
        enabled: true,
        oauth: { status: "expired", scope: "read", needsScope: "", expiresAt: null, connectedAt: "2026-01-01T00:00:00Z" },
        lastError: "",
        checkedAt: null,
      },
    }),
    "expired",
  );
  assert.equal(
    personalStateOf({
      ...server,
      myCredential: {
        id: "c1",
        authType: "bearer",
        authHeader: "",
        hasSecret: true,
        enabled: true,
        oauth: null,
        lastError: "",
        checkedAt: null,
      },
    }),
    "connected",
  );
});
