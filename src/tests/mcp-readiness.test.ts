import { recordedDb, type DbCall } from "./support/recorded-db";
import { sessionRow, signedIn } from "./support/console-session";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { accessSteps, diagnoseAccess, diagnosisOf, type DiagnosisServer } from "@/lib/mcp/diagnose";
import { mcpReadiness, readinessHint, readinessOf, unavailableReadiness, type ReadinessRow } from "@/lib/mcp/readiness";
import { grantOf } from "@/lib/mcp/tool-levels";
import { approveConsent } from "@/lib/oauth/consent";
import { oauthIssuer } from "@/lib/oauth/issuer";
import { resourceOfScope } from "@/lib/oauth/resource";
import { oauthConsentDecisionSchema, oauthConsentServersSchema } from "@/schemas/oauth";
import type { McpAssignmentView, McpChain, McpToolSpec } from "@/types/mcp";

const READ_TOOL: McpToolSpec = { name: "list_issues", title: "", description: "", inputSchema: { type: "object" }, action: "read" };
const WRITE_TOOL: McpToolSpec = { name: "create_issue", title: "", description: "", inputSchema: { type: "object" }, action: "write" };

const SELF: McpChain = { orgId: "org1", teamId: "", projectId: "", memberId: "", keyId: "", userId: "user1" };
const PROJECT: McpChain = { orgId: "org1", teamId: "", projectId: "proj1", memberId: "", keyId: "key1" };
const MEMBER: McpChain = { orgId: "org1", teamId: "", projectId: "", memberId: "mem1", keyId: "key2" };
const NO_COMPANY: McpChain = { orgId: "", teamId: "", projectId: "", memberId: "", keyId: "", userId: "user1" };

function row(overrides: Partial<ReadinessRow> = {}): ReadinessRow {
  return {
    id: "srv1",
    name: "Tracker",
    description: "Issues",
    kind: "remote",
    credentialMode: "shared",
    authType: "oauth",
    oauthGrant: "authorization_code",
    ...overrides,
  };
}

const NOTHING = { granted: null, lacking: false, toolless: false, needsScope: false, row: null };

test("readiness names the caller-fixable reason only for servers the caller is granted", () => {
  assert.deepEqual(readinessOf("srv1", NOTHING, SELF), unavailableReadiness("srv1"));
  assert.deepEqual(readinessOf("srv1", { ...NOTHING, row: row() }, SELF), unavailableReadiness("srv1"));

  const personal = readinessOf("srv1", { ...NOTHING, lacking: true, row: row({ credentialMode: "person" }) }, SELF);
  assert.equal(personal.state, "needs_my_credential");
  assert.deepEqual(personal.nextAction, { kind: "connect_personal", serverId: "srv1" });
  assert.deepEqual(personal.server, { name: "Tracker", description: "Issues", kind: "remote", credentialMode: "person", signIn: "oauth" });

  const project = readinessOf("srv1", { ...NOTHING, lacking: true, row: row({ credentialMode: "person" }) }, PROJECT);
  assert.deepEqual([project.state, project.nextAction], ["person_only", { kind: "ask_admin" }]);
  const member = readinessOf("srv1", { ...NOTHING, lacking: true, row: row({ credentialMode: "person" }) }, MEMBER);
  assert.deepEqual([member.state, member.nextAction], ["needs_my_credential", { kind: "ask_company_admin" }]);

  const company = readinessOf("srv1", { ...NOTHING, lacking: true, row: row({ credentialMode: "company" }) }, SELF);
  assert.deepEqual([company.state, company.nextAction], ["needs_company_credential", { kind: "ask_company_admin" }]);
  const platform = readinessOf("srv1", { ...NOTHING, lacking: true, row: row({ credentialMode: "company" }) }, NO_COMPANY);
  assert.deepEqual([platform.state, platform.nextAction], ["needs_company_credential", { kind: "ask_admin" }]);
  const noInstance = readinessOf("srv1", { ...NOTHING, lacking: true, noInstance: true, row: row({ credentialMode: "person" }) }, SELF);
  assert.deepEqual([noInstance.state, noInstance.nextAction], ["needs_company_credential", { kind: "ask_company_admin" }]);
  const noInstanceToolless = readinessOf(
    "srv1",
    { ...NOTHING, toolless: true, noInstance: true, row: row({ credentialMode: "person" }) },
    NO_COMPANY,
  );
  assert.deepEqual([noInstanceToolless.state, noInstanceToolless.nextAction], ["needs_company_credential", { kind: "ask_admin" }]);
  const shared = readinessOf("srv1", { ...NOTHING, lacking: true, row: row({ authType: "bearer" }) }, SELF);
  assert.deepEqual([shared.state, shared.nextAction, shared.server?.signIn], ["needs_shared_signin", { kind: "ask_admin" }, "static"]);

  const toolless = readinessOf("srv1", { ...NOTHING, toolless: true, row: row() }, SELF);
  assert.deepEqual([toolless.state, toolless.grant], ["no_tools", null]);
  const personToolless = readinessOf("srv1", { ...NOTHING, toolless: true, row: row({ credentialMode: "person" }) }, SELF);
  assert.deepEqual([personToolless.state, personToolless.nextAction], ["needs_my_credential", { kind: "connect_personal", serverId: "srv1" }]);
  const connectedToolless = readinessOf("srv1", { ...NOTHING, toolless: true, hasPersonal: true, row: row({ credentialMode: "person" }) }, SELF);
  assert.equal(connectedToolless.state, "no_tools");

  const granted = { serverId: "srv1", serverName: "Tracker", tools: [READ_TOOL, WRITE_TOOL], level: "all" as const };
  const ready = readinessOf("srv1", { ...NOTHING, granted, row: row() }, SELF);
  assert.equal(ready.state, "ready");
  assert.deepEqual(ready.grant, { maxAccess: "write", usefulFrom: "read", toolCount: 2, toolsAt: { read: 1, write: 2, all: 2 } });
  const scoped = readinessOf("srv1", { ...NOTHING, granted, needsScope: true, row: row({ credentialMode: "person" }) }, SELF);
  assert.deepEqual([scoped.state, scoped.nextAction], ["needs_scope", { kind: "connect_personal", serverId: "srv1" }]);

  assert.equal(readinessHint(unavailableReadiness("srv1")), "");
  assert.equal(readinessHint(ready), "");
  assert.match(readinessHint(personal), /^Tracker needs your own sign-in\. Connect your account for this server in LLM Hub under MCP servers/);
  assert.match(readinessHint(company), /company admin/);
  assert.deepEqual(grantOf([{ ...READ_TOOL, action: undefined }]).maxAccess, "all");
});

function serverRow(id: string, name: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name,
    description: `${name} description`,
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
    global: false,
    globalAccess: "all",
    template: false,
    credentialMode: "shared",
    credentialFallback: "none",
    toolsRestricted: false,
    allowedTools: [],
    tools: [READ_TOOL],
    toolActions: {},
    oauthLogin: null,
    installations: [],
    userCredentials: [],
    assignments: [],
    ...overrides,
  };
}

function includes(call: DbCall, relation: string): boolean {
  return call.steps.some((step) => step.method === "include" && step.args[0] === relation);
}

const ORG_RULE = {
  orgId: "org1",
  teamId: null,
  projectId: null,
  memberId: null,
  userId: null,
  keyId: null,
  access: "all",
  extraTools: [],
  blockedTools: [],
};
const FOREIGN_RULE = { ...ORG_RULE, orgId: "org2", org: { alias: "Globex" } };

test("batch readiness keeps unknown and forbidden servers indistinguishable and leaks no name", async () => {
  const mine = serverRow("srv-mine", "Mine", { assignments: [{ serverId: "srv-mine", ...ORG_RULE }] });
  const empty = serverRow("srv-empty", "Empty", { tools: [], assignments: [{ ...ORG_RULE, org: { alias: "Acme" } }] });
  const forbidden = serverRow("srv-forbidden", "Secret Payroll", { assignments: [FOREIGN_RULE] });
  recordedDb.reset({
    McpServer: {
      first: () => ({ id: "srv-mine" }),
      all: (call) => {
        if (includes(call, "userCredentials")) return [mine];
        if (includes(call, "assignments")) return [empty, forbidden];
        return [mine];
      },
    },
  });
  const ids = ["srv-mine", "srv-empty", "srv-forbidden", "srv-unknown"];
  const [ready, toolless, hidden, unknown] = await mcpReadiness(SELF, ids);
  assert.equal(ready?.state, "ready");
  assert.equal(ready?.server?.name, "Mine");
  assert.deepEqual([toolless?.state, toolless?.server?.name], ["no_tools", "Empty"]);
  assert.deepEqual({ ...hidden, serverId: "" }, { ...unknown, serverId: "" });
  assert.equal(hidden?.state, "not_available");
  assert.equal(JSON.stringify([hidden, unknown]).includes("Secret Payroll"), false);
  assert.equal(readinessHint(hidden ?? null), "");
});

test("readiness respects the token whitelist before reading anything", async () => {
  recordedDb.reset({ McpServer: { first: () => ({ id: "srv1" }), all: () => [serverRow("srv1", "Tracker", { global: true })] } });
  const narrowed: McpChain = { ...SELF, keyId: "tok1", serverIds: ["srv2"], keyNarrowsOnly: true };
  assert.deepEqual(await mcpReadiness(narrowed, ["srv1"]), [unavailableReadiness("srv1")]);
  assert.equal(recordedDb.calls.length, 0);
});

test("readiness reports a granted personal OAuth login that needs more scope", async () => {
  const personal = serverRow("srv1", "Tracker", {
    global: true,
    authType: "oauth",
    credentialMode: "person",
    userCredentials: [{ id: "cred1", instanceKey: "", authType: "oauth", authHeader: "", authSecret: "", oauthLogin: { status: "active" } }],
  });
  recordedDb.reset({
    McpServer: { first: () => ({ id: "srv1" }), all: (call) => (includes(call, "userCredentials") ? [personal] : [personal]) },
    McpUserOAuthLogin: { all: () => [{ credentialId: "cred1", needsScope: "repo" }] },
  });
  const [readiness] = await mcpReadiness(SELF, ["srv1"]);
  assert.deepEqual([readiness?.state, readiness?.nextAction], ["needs_scope", { kind: "connect_personal", serverId: "srv1" }]);
  assert.equal(readiness?.grant?.toolCount, 1);
});

function diagnosisServer(overrides: Partial<DiagnosisServer> = {}): DiagnosisServer {
  return {
    id: "srv1",
    name: "Tracker",
    enabled: true,
    defaultAccess: "none",
    toolsRestricted: false,
    allowedTools: [],
    tools: [READ_TOOL, WRITE_TOOL],
    rules: [],
    credentialMode: "shared",
    credentialFallback: "none",
    ...overrides,
  };
}

function rule(scope: McpAssignmentView["scope"], id: string, access: McpAssignmentView["access"]): McpAssignmentView {
  return { scope, id, label: id, access, extraTools: [], blockedTools: [] };
}

const SUBJECT = { kind: "user" as const, id: "user1", label: "user1", active: true, narrowsOnly: false };

function checks(server: DiagnosisServer, chain: McpChain) {
  return accessSteps(server, chain).steps.map((step) => [step.check, step.ok]);
}

test("diagnosis walks the checks in order and stops at the first failure", () => {
  assert.deepEqual(checks(diagnosisServer({ enabled: false }), SELF), [["enabled", false]]);
  const token: McpChain = { ...SELF, keyId: "tok1", serverIds: ["other"], keyNarrowsOnly: true };
  assert.deepEqual(checks(diagnosisServer({ defaultAccess: "all" }), token), [
    ["enabled", true],
    ["whitelist", false],
  ]);
  assert.deepEqual(checks(diagnosisServer(), SELF), [
    ["enabled", true],
    ["default", false],
  ]);
  const blocked = accessSteps(diagnosisServer({ defaultAccess: "all", rules: [rule("org", "org1", "none")] }), SELF);
  assert.deepEqual(
    blocked.steps.map((step) => step.check),
    ["enabled", "default", "blocked"],
  );
  assert.deepEqual(blocked.steps[2], { check: "blocked", ok: false, rule: rule("org", "org1", "none") });
  const writeOnly = diagnosisServer({ tools: [WRITE_TOOL], rules: [rule("org", "org1", "read")] });
  assert.deepEqual(checks(writeOnly, SELF).at(-1), ["level", false]);
  const allowlisted = diagnosisServer({ defaultAccess: "all", toolsRestricted: true, allowedTools: [] });
  assert.deepEqual(checks(allowlisted, SELF).slice(-2), [
    ["level", true],
    ["allowlist", false],
  ]);
});

test("diagnosis names the missing credential kind, the company connection, and the ready tools", () => {
  const person = diagnosisServer({ defaultAccess: "read", credentialMode: "person" });
  const lacking = { granted: null, lacking: true, companyConnected: false };
  const projectView = diagnosisOf(person, { ...SUBJECT, kind: "project", id: "proj1" }, PROJECT, lacking);
  assert.deepEqual(projectView.steps.at(-1), { check: "credentials", ok: false, mode: "person", fallback: "none", missing: "person_only" });
  assert.equal(projectView.ready, false);

  const company = diagnosisServer({ defaultAccess: "read", credentialMode: "company" });
  const companyView = diagnosisOf(company, SUBJECT, SELF, lacking);
  assert.deepEqual(
    companyView.steps.slice(-2).map((step) => [step.check, step.ok]),
    [
      ["credentials", false],
      ["company", false],
    ],
  );

  const ready = diagnosisOf(person, SUBJECT, SELF, {
    granted: { level: "read", tools: ["list_issues"] },
    lacking: false,
    companyConnected: false,
  });
  assert.deepEqual(ready.steps.at(-1), { check: "ready", ok: true, level: "read", tools: ["list_issues"] });
  assert.deepEqual([ready.ready, ready.level, ready.tools], [true, "read", ["list_issues"]]);

  const narrowing: McpChain = { ...SELF, keyId: "tok1", serverIds: ["srv1"], keyNarrowsOnly: true };
  const keyAll = diagnosisServer({ defaultAccess: "read", rules: [rule("key", "tok1", "all")] });
  const level = accessSteps(keyAll, narrowing).steps.find((step) => step.check === "level");
  assert.deepEqual(level && level.check === "level" ? [level.level, level.reachable] : null, ["read", 1]);
});

test("diagnosis refuses callers without rule rights and subjects outside the caller's company", async () => {
  await signedIn();
  recordedDb.reset({ Session: { first: () => sessionRow(["mcp:read"]) } });
  await assert.rejects(diagnoseAccess({ serverId: "srv1", subject: { kind: "user", id: "user1" } }), { message: "FORBIDDEN" });
  assert.deepEqual(
    recordedDb.calls.map((call) => call.model),
    ["Session"],
  );

  recordedDb.reset({
    Session: { first: () => sessionRow(["mcp:install"], { orgId: "org1" }) },
    McpServer: { first: () => ({ ...diagnosisServer(), global: true, globalAccess: "all", kind: "remote", assignments: [] }) },
    Member: { first: () => ({ id: "mem9", name: "Other", email: "", orgId: "org2", teamId: null }) },
  });
  await assert.rejects(diagnoseAccess({ serverId: "srv1", subject: { kind: "member", id: "mem9" } }), { message: "NOT_FOUND" });
  assert.equal(recordedDb.called("McpServer").length, 0);
});

test("consent schemas drop a stale owner target instead of failing", () => {
  const requestId = "a".repeat(32);
  const decision = oauthConsentDecisionSchema.parse({
    requestId,
    target: { kind: "member", id: "mem1" },
    servers: [{ id: "srv1", access: "read" }],
    lifetimeDays: 30,
  });
  assert.equal("target" in decision, false);
  assert.deepEqual(oauthConsentServersSchema.parse({ requestId, target: { kind: "project", id: "p1" } }), { requestId });
});

test("approving consent always binds the grant to the signed-in user", async () => {
  await signedIn();
  const requestId = "b".repeat(32);
  const resource = resourceOfScope(oauthIssuer(), { kind: "server", serverId: "srv1" });
  const granted = serverRow("srv1", "Tracker", { global: true });
  recordedDb.reset({
    Session: { first: () => sessionRow(["mcp:connect"], { orgId: "org1" }) },
    OAuthAuthorization: {
      first: () => ({
        id: requestId,
        clientId: "lho_client_x",
        userId: null,
        codeHash: null,
        expiresAt: new Date(Date.now() + 60_000),
        resource,
        redirectUri: "http://127.0.0.1:4000/cb",
        state: "s",
        scope: "mcp",
        client: { id: "lho_client_x", name: "Editor", redirectUris: ["http://127.0.0.1:4000/cb"], source: "registered", logoUri: "" },
      }),
      updateAndCount: () => 1,
    },
    User: { first: () => ({ id: "u1", blocked: false, credentialsSuspendedAt: null, orgId: "org1" }) },
    McpServer: {
      first: () => ({ id: "srv1" }),
      all: (call) => (includes(call, "userCredentials") ? [granted] : [{ id: "srv1", description: "" }]),
      aggregate: () => ({ servers: 1 }),
    },
  });
  const result = await approveConsent({
    requestId,
    target: { kind: "member", id: "mem1" },
    servers: [{ id: "srv1", access: "read" }],
    lifetimeDays: 1,
  });
  assert.match(result.redirect, /^http:\/\/127\.0\.0\.1:4000\/cb\?code=/);
  const key = recordedDb.called("VirtualKey", "create")[0]?.data as Record<string, unknown>;
  assert.deepEqual([key.kind, key.userId, key.memberId, key.projectId, key.orgId], ["oauth", "u1", null, null, "org1"]);
  assert.ok(!recordedDb.called("Member").length);
  const audit = recordedDb
    .called("GatewayAuditLog", "create")
    .map((call) => call.data as { action: string; afterJson: string })
    .find((entry) => entry.action === "oauth.consent");
  assert.deepEqual(JSON.parse(audit?.afterJson ?? "{}").target, { kind: "self" });
});
