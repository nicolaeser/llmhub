import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  allowlistOf,
  companyStateOf,
  disabledToolsOf,
  healthOf,
  modeChoiceOf,
  nextStepOf,
  rowStatusOf,
  sameActions,
  sameMode,
  serverInputOf,
  toolRowsOf,
  type StepRole,
} from "@/app/(app)/mcp/_components/server-view";
import type { McpInstallationStatusView, McpReadiness, McpReadinessAction, McpReadinessState, McpServerView, McpToolSpec } from "@/types/mcp";

function tool(name: string, extra: Partial<McpToolSpec> = {}): McpToolSpec {
  return { name, title: "", description: "", inputSchema: {}, ...extra };
}

function server(change: Partial<McpServerView> = {}): McpServerView {
  return {
    id: "srv",
    name: "GitHub",
    description: "",
    url: "https://mcp.example.com/mcp",
    authType: "bearer",
    authHeader: "",
    hasSecret: true,
    oauthGrant: "authorization_code",
    oauthClientId: "",
    oauthScopes: "",
    oauth: null,
    internal: false,
    kind: "remote",
    media: null,
    knowledge: null,
    enabled: true,
    global: false,
    defaultAccess: "none",
    template: false,
    credentialMode: "shared",
    credentialFallback: "none",
    myCredential: null,
    personalConnectionCount: 0,
    toolsRestricted: false,
    allowedTools: [],
    tools: [tool("list_issues", { action: "read" }), tool("close_issue"), tool("delete_repo", { hint: "delete" })],
    toolActions: {},
    installations: [],
    instanceCount: { total: 0, enabled: 0, failing: 0 },
    transport: "streamable_http",
    protocolVersion: "2025-06-18",
    era: "modern",
    refreshedAt: "2026-12-01T10:00:00.000Z",
    lastError: "",
    status: "connected",
    assignments: [],
    updatedAt: "2026-12-01T10:00:00.000Z",
    ...change,
  };
}

function readiness(
  state: McpReadinessState,
  nextAction: McpReadinessAction = { kind: "none" },
  signIn: "oauth" | "static" = "static",
): McpReadiness {
  return {
    serverId: "srv",
    state,
    nextAction,
    server: { name: "GitHub", description: "", kind: "remote", credentialMode: "person", signIn },
    grant: null,
  };
}

function installation(change: Partial<McpInstallationStatusView> = {}): McpInstallationStatusView {
  return {
    id: "inst",
    orgId: "org-a",
    orgLabel: "Acme",
    enabled: true,
    baseUrl: "",
    authType: "bearer",
    authHeader: "",
    hasSecret: true,
    oauth: null,
    lastError: "",
    checkedAt: null,
    ...change,
  };
}

const MANAGER: StepRole = { manage: true, installs: true, companyId: null };
const USER: StepRole = { manage: false, installs: false, companyId: "org-a" };
const INSTALLER: StepRole = { manage: false, installs: true, companyId: "org-a" };

test("healthOf describes the server itself, not the viewer", () => {
  assert.equal(healthOf(server()), "connected");
  assert.equal(healthOf(server({ enabled: false })), "disabled");
  assert.equal(healthOf(server({ refreshedAt: null })), "unchecked");
  assert.equal(healthOf(server({ lastError: "MCP_TIMEOUT" })), "error");
  assert.equal(healthOf(server({ kind: "media", refreshedAt: null })), "active");
  assert.equal(healthOf(server({ authType: "oauth" })), "signin");
  assert.equal(
    healthOf(server({ authType: "oauth", oauth: { status: "active", scope: "", needsScope: "", expiresAt: null, connectedAt: "" } })),
    "connected",
  );
  assert.equal(healthOf(server({ authType: "oauth", credentialMode: "company", refreshedAt: null })), "unchecked");
  assert.equal(healthOf(server({ lastError: "MCP_AUTH_REQUIRED" })), "signin");
  assert.equal(healthOf(server({ lastError: "MCP_AUTH_REQUIRED", credentialMode: "company" })), "error");
});

test("rowStatusOf shows health to managers and readiness to everyone else", () => {
  assert.deepEqual(rowStatusOf(server({ lastError: "X" }), readiness("ready"), true), { kind: "health", value: "error", tone: "danger" });
  assert.deepEqual(rowStatusOf(server(), null, false), { kind: "pending" });
  assert.deepEqual(rowStatusOf(server(), readiness("needs_my_credential"), false), {
    kind: "readiness",
    value: "needs_my_credential",
    tone: "warning",
  });
  assert.deepEqual(rowStatusOf(server(), readiness("ready"), false), { kind: "readiness", value: "ready", tone: "success" });
  assert.deepEqual(rowStatusOf(server(), readiness("not_available"), false), { kind: "readiness", value: "not_available", tone: "default" });
});

test("nextStepOf picks exactly one next step per state", () => {
  assert.deepEqual(nextStepOf(server({ enabled: false }), null, MANAGER), { kind: "enable" });
  assert.deepEqual(nextStepOf(server({ enabled: false }), null, USER), { kind: "none" });
  assert.deepEqual(nextStepOf(server({ authType: "oauth" }), null, MANAGER), { kind: "shared_signin", again: "false" });
  assert.deepEqual(
    nextStepOf(
      server({ authType: "oauth", oauth: { status: "expired", scope: "", needsScope: "", expiresAt: null, connectedAt: "" } }),
      null,
      MANAGER,
    ),
    { kind: "shared_signin", again: "true" },
  );
  assert.deepEqual(
    nextStepOf(
      server({ authType: "oauth", oauth: { status: "active", scope: "", needsScope: "repo", expiresAt: null, connectedAt: "" } }),
      null,
      MANAGER,
    ),
    { kind: "shared_signin", again: "more" },
  );
  assert.deepEqual(nextStepOf(server({ lastError: "MCP_TIMEOUT" }), null, MANAGER), { kind: "recheck" });
  assert.deepEqual(nextStepOf(server({ credentialMode: "company", template: true }), null, MANAGER), { kind: "setup_companies" });
  assert.deepEqual(nextStepOf(server({ credentialMode: "company", template: true }), null, INSTALLER), {
    kind: "company_setup",
    orgId: "org-a",
    auth: "static",
  });
  assert.deepEqual(
    nextStepOf(server({ credentialMode: "company", template: true, installations: [installation()] }), readiness("ready"), INSTALLER),
    { kind: "connect_client" },
  );
  assert.deepEqual(
    nextStepOf(
      server({ credentialMode: "person" }),
      readiness("needs_my_credential", { kind: "connect_personal", serverId: "srv" }, "oauth"),
      USER,
    ),
    { kind: "personal", auth: "oauth", again: false },
  );
  assert.deepEqual(
    nextStepOf(server({ credentialMode: "person" }), readiness("needs_scope", { kind: "connect_personal", serverId: "srv" }, "oauth"), USER),
    { kind: "personal", auth: "oauth", again: true },
  );
  assert.deepEqual(nextStepOf(server(), readiness("needs_shared_signin", { kind: "ask_admin" }), USER), { kind: "ask", who: "admin" });
  assert.deepEqual(nextStepOf(server(), readiness("needs_company_credential", { kind: "ask_company_admin" }), USER), {
    kind: "ask",
    who: "company_admin",
  });
  assert.deepEqual(nextStepOf(server(), readiness("needs_shared_signin", { kind: "ask_admin" }), { ...MANAGER }), { kind: "none" });
  assert.deepEqual(nextStepOf(server(), readiness("not_available"), USER), { kind: "none" });
  assert.deepEqual(nextStepOf(server(), readiness("ready"), USER), { kind: "connect_client" });
});

test("companyStateOf reads the stored company credential and its last check", () => {
  assert.equal(companyStateOf(null), "missing");
  assert.equal(companyStateOf(installation({ enabled: false })), "paused");
  assert.equal(companyStateOf(installation({ hasSecret: false })), "missing");
  assert.equal(companyStateOf(installation({ authType: "none", hasSecret: false })), "unchecked");
  assert.equal(companyStateOf(installation({ authType: "oauth" })), "signin");
  assert.equal(
    companyStateOf(
      installation({ authType: "oauth", oauth: { status: "expired", scope: "", needsScope: "", expiresAt: null, connectedAt: "" } }),
    ),
    "expired",
  );
  assert.equal(companyStateOf(installation({ lastError: "MCP_HTTP_401", checkedAt: "2026-12-01T10:00:00.000Z" })), "error");
  assert.equal(companyStateOf(installation({ checkedAt: "2026-12-01T10:00:00.000Z" })), "connected");
});

test("tool rows merge the allowlist with the tool classification", () => {
  const restricted = server({ toolsRestricted: true, allowedTools: ["list_issues"] });
  const off = new Set(disabledToolsOf(restricted));
  assert.deepEqual([...off], ["close_issue", "delete_repo"]);
  const rows = toolRowsOf(restricted.tools, off, { close_issue: "write" });
  assert.deepEqual(
    rows.map((row) => [row.name, row.enabled, row.action ?? null, row.hint ?? null]),
    [
      ["list_issues", true, "read", null],
      ["close_issue", false, "write", null],
      ["delete_repo", false, null, "delete"],
    ],
  );
  assert.deepEqual(allowlistOf(restricted.tools, new Set()), { toolsRestricted: false, allowedTools: [] });
  assert.deepEqual(allowlistOf(restricted.tools, new Set(["delete_repo"])), {
    toolsRestricted: true,
    allowedTools: ["list_issues", "close_issue"],
  });
  assert.equal(sameActions({ a: "read" }, { a: "read" }), true);
  assert.equal(sameActions({ a: "read" }, { a: "write" }), false);
  assert.equal(sameActions({}, { a: "write" }), false);
});

test("mode choices compare mode and fallback and serverInputOf keeps stored values", () => {
  assert.deepEqual(modeChoiceOf(server({ credentialMode: "company", credentialFallback: "shared" })), {
    credentialMode: "company",
    credentialFallback: "none",
  });
  assert.equal(
    sameMode({ credentialMode: "person", credentialFallback: "none" }, { credentialMode: "person", credentialFallback: "shared" }),
    false,
  );
  const input = serverInputOf(server({ toolsRestricted: true, allowedTools: ["list_issues"] }), { name: "Renamed" });
  assert.equal(input.id, "srv");
  assert.equal(input.name, "Renamed");
  assert.equal(input.secret, "");
  assert.equal(input.clearSecret, false);
  assert.deepEqual(input.allowedTools, ["list_issues"]);
  assert.equal(input.credentialFallback, "none");
});
