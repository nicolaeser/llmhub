import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  chooseInstancePerCall,
  companyConnectionOf,
  companyInstancesAllowed,
  countOf,
  editableScopes,
  installationOf,
  instanceCredentialRole,
  instancePersonalStateOf,
  instancesSupported,
  instanceStateOf,
  instanceTestable,
  instanceUrlValid,
  serverHasDefault,
  slugProblem,
  sortedInstances,
  suggestedSlug,
  withCompanyInstances,
  withInstance,
  withoutInstance,
  withTest,
} from "@/components/mcp/instance-view";
import type { McpInstallationStatusView, McpInstanceView, McpPersonalCredentialView } from "@/types/mcp";

function instance(change: Partial<McpInstanceView> = {}): McpInstanceView {
  return {
    id: "i1",
    serverId: "s1",
    scope: "platform",
    orgId: null,
    orgLabel: "",
    name: "pve-01",
    slug: "pve-01",
    description: "",
    enabled: true,
    baseUrl: "https://pve-01.example.com:8006/api2/json",
    authType: "header",
    authHeader: "Authorization",
    hasSecret: true,
    oauth: null,
    canEdit: true,
    myCredential: null,
    lastError: "",
    checkedAt: null,
    createdAt: "2026-12-09T10:00:00.000Z",
    updatedAt: "2026-12-09T10:00:00.000Z",
    ...change,
  };
}

function credential(change: Partial<McpPersonalCredentialView> = {}): McpPersonalCredentialView {
  return {
    id: "c1",
    authType: "bearer",
    authHeader: "",
    hasSecret: true,
    enabled: true,
    oauth: null,
    lastError: "",
    checkedAt: null,
    ...change,
  };
}

const login = { status: "active" as const, scope: "", needsScope: "", expiresAt: null, connectedAt: "2026-12-09T10:00:00.000Z" };

test("instanceStateOf reports pause, sign-in, error and check state in that order", () => {
  assert.equal(instanceStateOf(instance({ enabled: false, lastError: "MCP_FAILED" })), "paused");
  assert.equal(instanceStateOf(instance({ authType: "oauth", oauth: null })), "signin");
  assert.equal(instanceStateOf(instance({ authType: "oauth", oauth: { ...login, status: "expired" } })), "expired");
  assert.equal(instanceStateOf(instance({ lastError: "MCP_UNREACHABLE" })), "error");
  assert.equal(instanceStateOf(instance({ checkedAt: "2026-12-09T10:00:00.000Z" })), "connected");
  assert.equal(instanceStateOf(instance()), "unchecked");
});

test("instancePersonalStateOf mirrors the personal credential states", () => {
  assert.equal(instancePersonalStateOf(instance()), "required");
  assert.equal(instancePersonalStateOf(instance({ myCredential: credential({ enabled: false }) })), "required");
  assert.equal(instancePersonalStateOf(instance({ myCredential: credential({ hasSecret: false }) })), "required");
  assert.equal(instancePersonalStateOf(instance({ myCredential: credential() })), "connected");
  assert.equal(instancePersonalStateOf(instance({ myCredential: credential({ authType: "oauth", oauth: null }) })), "required");
  assert.equal(
    instancePersonalStateOf(instance({ myCredential: credential({ authType: "oauth", oauth: { ...login, status: "expired" } }) })),
    "expired",
  );
  assert.equal(
    instancePersonalStateOf(instance({ myCredential: credential({ authType: "oauth", oauth: { ...login, needsScope: "write" } }) })),
    "more_access",
  );
});

test("instances exist for remote and hosted servers only", () => {
  assert.equal(instancesSupported({ kind: "remote" }), true);
  assert.equal(instancesSupported({ kind: "hosted" }), true);
  assert.equal(instancesSupported({ kind: "media" }), false);
  assert.equal(instancesSupported({ kind: "knowledge" }), false);
  assert.equal(instanceTestable({ kind: "hosted" }), true);
  assert.equal(instanceTestable({ kind: "knowledge" }), false);
});

test("instanceCredentialRole follows credential mode and fallback per scope", () => {
  assert.equal(instanceCredentialRole({ credentialMode: "shared", credentialFallback: "none" }, null), "own");
  assert.equal(instanceCredentialRole({ credentialMode: "company", credentialFallback: "none" }, "org1"), "own");
  assert.equal(instanceCredentialRole({ credentialMode: "person", credentialFallback: "none" }, null), "personal");
  assert.equal(instanceCredentialRole({ credentialMode: "person", credentialFallback: "shared" }, null), "fallback");
  assert.equal(instanceCredentialRole({ credentialMode: "person", credentialFallback: "shared" }, "org1"), "personal");
  assert.equal(instanceCredentialRole({ credentialMode: "person", credentialFallback: "company" }, "org1"), "fallback");
});

test("editableScopes offers platform to managers and only installable companies the caller sets up", () => {
  const companies = [
    { id: "org1", alias: "Acme" },
    { id: "org2", alias: "Globex" },
  ];
  const company = { credentialMode: "company" as const, credentialFallback: "none" as const };
  const shared = { credentialMode: "shared" as const, credentialFallback: "none" as const };
  assert.deepEqual(
    editableScopes(company, { canManagePlatform: true, companyIds: "all" }, companies, "Platform").map((row) => row.key),
    ["platform", "org:org1", "org:org2"],
  );
  assert.deepEqual(
    editableScopes(company, { canManagePlatform: false, companyIds: ["org2"] }, companies, "Platform").map((row) => row.orgId),
    ["org2"],
  );
  assert.deepEqual(
    editableScopes(shared, { canManagePlatform: true, companyIds: "all" }, companies, "Platform").map((row) => row.key),
    ["platform"],
  );
  assert.equal(companyInstancesAllowed({ credentialMode: "person", credentialFallback: "company" }), true);
  assert.equal(companyInstancesAllowed({ credentialMode: "person", credentialFallback: "shared" }), false);
});

test("slugProblem and suggestedSlug validate identifiers live", () => {
  assert.equal(slugProblem("", []), "empty");
  assert.equal(slugProblem("default", []), "reserved");
  assert.equal(slugProblem("sse", []), "reserved");
  assert.equal(slugProblem("Bad Slug", []), "invalid");
  assert.equal(slugProblem("-edge", []), "invalid");
  assert.equal(slugProblem("pve-01", ["pve-01"]), "taken");
  assert.equal(slugProblem("pve-02", ["pve-01"]), null);
  assert.equal(suggestedSlug("PVE 01 Frankfurt", []), "pve-01-frankfurt");
  assert.equal(suggestedSlug("pve-01", ["pve-01"]), "pve-01-2");
  assert.equal(suggestedSlug("  ", []), "");
});

test("instanceUrlValid accepts empty and http(s) URLs only", () => {
  assert.equal(instanceUrlValid(""), true);
  assert.equal(instanceUrlValid("https://pve-01.example.com:8006/api2/json"), true);
  assert.equal(instanceUrlValid("ftp://example.com"), false);
  assert.equal(instanceUrlValid("https://"), false);
  assert.equal(instanceUrlValid("pve-01"), false);
});

test("sortedInstances lists platform instances before company ones", () => {
  const rows = sortedInstances([
    instance({ id: "a", name: "zeta", orgId: "org1", orgLabel: "Acme" }),
    instance({ id: "b", name: "beta" }),
    instance({ id: "c", name: "alpha" }),
  ]);
  assert.deepEqual(
    rows.map((row) => row.id),
    ["c", "b", "a"],
  );
});

test("list updates replace, append, remove and apply a test result", () => {
  const first = instance();
  const second = instance({ id: "i2", slug: "pve-02" });
  assert.deepEqual(
    withInstance([first], second).map((row) => row.id),
    ["i1", "i2"],
  );
  assert.equal(withInstance([first, second], { ...second, name: "renamed" })[1]!.name, "renamed");
  assert.deepEqual(
    withoutInstance([first, second], "i1").map((row) => row.id),
    ["i2"],
  );
  const failed = withTest(first, { connected: false, error: "MCP_UNREACHABLE", checkedAt: "2026-12-09T11:00:00.000Z" });
  assert.equal(failed.lastError, "MCP_UNREACHABLE");
  assert.equal(withTest(failed, { connected: true, error: "MCP_FAILED", checkedAt: "2026-12-09T11:05:00.000Z" }).lastError, "");
  assert.deepEqual(countOf([first, { ...second, lastError: "X" }, instance({ id: "i3", enabled: false, lastError: "Y" })]), {
    total: 3,
    enabled: 2,
    failing: 1,
  });
});

test("chooseInstancePerCall and serverHasDefault decide when clients see the instance argument", () => {
  assert.equal(chooseInstancePerCall({ enabled: 1 }, false), false);
  assert.equal(chooseInstancePerCall({ enabled: 1 }, true), true);
  assert.equal(chooseInstancePerCall({ enabled: 2 }, false), true);
  const base = {
    credentialMode: "shared" as const,
    credentialFallback: "none" as const,
    kind: "remote" as const,
    url: "https://mcp.example.com",
  };
  assert.equal(serverHasDefault(base), true);
  assert.equal(serverHasDefault({ ...base, url: "" }), false);
  assert.equal(serverHasDefault({ ...base, credentialMode: "company" }), false);
  assert.equal(serverHasDefault({ ...base, credentialMode: "person" }), true);
  assert.equal(serverHasDefault({ ...base, credentialMode: "person", credentialFallback: "shared" }), true);
  assert.equal(serverHasDefault({ ...base, credentialMode: "person", credentialFallback: "company" }), false);
});

test("company helpers map instances to installations and summarize connection state", () => {
  const own = instance({ id: "c1", orgId: "org1", orgLabel: "Acme", scope: "company" });
  assert.equal(installationOf(instance()), null);
  assert.equal(installationOf(own)?.orgId, "org1");
  const other: McpInstallationStatusView = { ...installationOf(instance({ id: "x", orgId: "org2", orgLabel: "Globex" }))! };
  const server = { installations: [other] };
  const next = withCompanyInstances(server, "org1", [instance(), own]);
  assert.deepEqual(
    next.installations.map((row) => row.id),
    ["x", "c1"],
  );
  assert.equal(companyConnectionOf(next.installations, "org1"), "connected");
  assert.equal(companyConnectionOf([], "org1"), "missing");
  assert.equal(companyConnectionOf([{ ...installationOf(own)!, enabled: false }], "org1"), "paused");
  assert.equal(companyConnectionOf([{ ...installationOf(own)!, hasSecret: false }], "org1"), "missing");
});
