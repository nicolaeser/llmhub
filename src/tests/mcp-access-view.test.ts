import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "bun:test";
import { createTranslator } from "next-intl";
import {
  explainRule,
  firstFailure,
  fixOf,
  grantModeOf,
  levelCounts,
  replaceCompanyRules,
  ruleRows,
  rulesOfCompany,
  ruleSummary,
  stepMessage,
  type AccessPolicy,
} from "@/app/(app)/mcp/_components/access-view";
import { clientRows, grantRow, levelOf, matchesClient, tokenRow } from "@/app/(app)/mcp/_components/clients-view";
import { grantLevelsUpTo, pinnedLevel } from "@/app/(app)/mcp/_components/token-levels";
import type {
  McpAssignmentView,
  McpDiagnosisStep,
  McpRuleAccess,
  McpTargetOption,
  McpTargetOptions,
  McpTokenView,
  McpToolSpec,
} from "@/types/mcp";
import type { OAuthGrantView } from "@/types/oauth";

function tool(name: string, action?: McpToolSpec["action"]): McpToolSpec {
  return { name, title: "", description: "", inputSchema: {}, ...(action ? { action } : {}) };
}

const POLICY: AccessPolicy = {
  defaultAccess: "none",
  toolsRestricted: false,
  allowedTools: [],
  tools: [tool("list", "read"), tool("search", "read"), tool("update", "write"), tool("drop", "delete"), tool("odd")],
};

function rule(scope: McpAssignmentView["scope"], id: string, access: McpRuleAccess, change: Partial<McpAssignmentView> = {}): McpAssignmentView {
  return { scope, id, label: id, access, extraTools: [], blockedTools: [], ...change };
}

function option(id: string, change: Partial<McpTargetOption> = {}): McpTargetOption {
  return {
    id,
    label: id,
    detail: "",
    orgId: "",
    teamId: "",
    projectId: "",
    memberId: "",
    userId: "",
    serverIds: [],
    narrowsOnly: false,
    ...change,
  };
}

const OPTIONS: McpTargetOptions = {
  org: [option("acme"), option("globex")],
  team: [option("ops", { orgId: "acme" })],
  project: [],
  member: [option("mia", { orgId: "acme", teamId: "ops" }), option("gus", { orgId: "globex" })],
  user: [option("uli", { orgId: "acme" })],
  key: [option("ci", { orgId: "acme", teamId: "ops", memberId: "mia" })],
};

test("rule summaries name the shape of a rule in plain parts", () => {
  assert.deepEqual(ruleSummary(rule("org", "acme", "none")), { kind: "blocked" });
  assert.deepEqual(ruleSummary(rule("org", "acme", "none", { extraTools: ["list"] })), { kind: "only", tools: 1 });
  assert.deepEqual(ruleSummary(rule("org", "acme", "inherit", { blockedTools: ["drop"] })), { kind: "inherit", hidden: 1 });
  assert.deepEqual(ruleSummary(rule("org", "acme", "read", { extraTools: ["update"], blockedTools: ["search"] })), {
    kind: "level",
    level: "read",
    extra: 1,
    hidden: 1,
  });
  assert.deepEqual(ruleSummary(rule("org", "acme", "all", { extraTools: ["odd"] })), { kind: "level", level: "all", extra: 0, hidden: 0 });
  assert.equal(grantModeOf(rule("org", "acme", "none", { extraTools: ["list"] })), "only");
  assert.equal(grantModeOf(rule("org", "acme", "none")), "level");
  assert.equal(grantModeOf(rule("org", "acme", "inherit")), "inherit");
});

test("level counts follow the tool classification and the server allowlist", () => {
  assert.deepEqual(levelCounts(POLICY), { none: 0, read: 2, write: 3, all: 5 });
  assert.deepEqual(levelCounts({ ...POLICY, toolsRestricted: true, allowedTools: ["list", "drop"] }), { none: 0, read: 1, write: 1, all: 2 });
});

test("rule rows show the effective result and where it comes from", () => {
  const rules = [rule("member", "mia", "all"), rule("org", "acme", "read"), rule("user", "uli", "inherit", { blockedTools: ["list"] })];
  const rows = ruleRows(POLICY, rules, OPTIONS);
  assert.deepEqual(
    rows.map((row) => row.rule.id),
    ["acme", "mia", "uli"],
  );
  const [company, person, user] = rows;
  assert.deepEqual(company?.result, { state: "granted", level: "read", tools: 2, total: 5 });
  assert.deepEqual(company?.origin, { kind: "here" });
  assert.equal(person?.result?.state, "granted");
  assert.equal(person?.origin?.kind, "capped");
  if (person?.origin?.kind === "capped") {
    assert.equal(person.origin.wanted, "all");
    assert.equal(person.origin.level, "read");
    assert.equal(person.origin.from.kind === "rule" && person.origin.from.rule.id, "acme");
  }
  assert.deepEqual(user?.result, { state: "granted", level: "read", tools: 1, total: 5 });
  assert.equal(user?.origin?.kind, "inherited");
  assert.equal(user?.companyId, "acme");
});

test("a key rule below a blocking company rule is capped to no access", () => {
  const rules = [rule("org", "acme", "none"), rule("key", "ci", "write")];
  const explained = explainRule(POLICY, rules, rules[1]!, OPTIONS.key[0]!);
  assert.deepEqual(explained.result, { state: "blocked" });
  assert.equal(explained.origin.kind, "capped");
});

test("rules without loaded targets keep their row but have no result", () => {
  const rows = ruleRows(POLICY, [rule("project", "gone", "read")], OPTIONS);
  assert.equal(rows[0]?.result, null);
  assert.equal(rows[0]?.origin, null);
  assert.equal(ruleRows(POLICY, [rule("org", "acme", "read")], null)[0]?.result, null);
});

test("company rule sets split and merge by the holder's company", () => {
  const rules = [rule("org", "acme", "read"), rule("member", "gus", "write"), rule("user", "uli", "all")];
  assert.deepEqual(
    rulesOfCompany(rules, OPTIONS, "acme").map((item) => item.id),
    ["acme", "uli"],
  );
  const merged = replaceCompanyRules(rules, [rule("team", "ops", "write")], OPTIONS, "acme");
  assert.deepEqual(
    merged.map((item) => item.id),
    ["gus", "ops"],
  );
});

test("diagnosis steps map to message ids with plain values", () => {
  const steps: McpDiagnosisStep[] = [
    { check: "enabled", ok: true },
    { check: "whitelist", ok: false, serverIds: [], narrowsOnly: true },
    { check: "default", ok: true, usesDefault: true, defaultAccess: "read" },
    { check: "blocked", ok: false, rule: rule("org", "acme", "none") },
    { check: "level", ok: false, level: "read", limitedBy: { kind: "default" }, catalogCount: 4, reachable: 0 },
    { check: "allowlist", ok: true, restricted: true, allowed: 3 },
    { check: "credentials", ok: false, mode: "company", fallback: "none", missing: "company" },
    { check: "company", ok: false, companyId: "acme" },
    { check: "ready", ok: true, level: "write", tools: ["a", "b"] },
  ];
  assert.deepEqual(
    steps.map((step) => stepMessage(step)),
    [
      { id: "enabled.ok", values: {} },
      { id: "whitelist.failed", values: { kind: "token" } },
      { id: "default.ok", values: { uses: "yes", level: "read" } },
      { id: "blocked.failed", values: { sourceKind: "rule", scope: "org", label: "acme" } },
      { id: "level.failed", values: { level: "read", reachable: 0, total: 4, sourceKind: "default", scope: "none", label: "" } },
      { id: "allowlist.ok", values: { restricted: "yes", allowed: 3 } },
      { id: "credentials.failed", values: { mode: "company", missing: "company" } },
      { id: "company.failed", values: {} },
      { id: "ready.ok", values: { level: "write", count: 2 } },
    ],
  );
  assert.equal(firstFailure({ steps })?.check, "whitelist");
  assert.equal(firstFailure({ steps: [steps[0]!] }), null);
});

test("each failing step suggests the fix that applies to its subject", () => {
  const person = { kind: "member" as const, narrowsOnly: false };
  const token = { kind: "key" as const, narrowsOnly: true };
  const blocking = rule("org", "acme", "none");
  assert.deepEqual(fixOf({ check: "default", ok: false, usesDefault: true, defaultAccess: "none" }, person), { kind: "grant" });
  assert.deepEqual(fixOf({ check: "default", ok: false, usesDefault: true, defaultAccess: "none" }, token), { kind: "owner" });
  assert.deepEqual(fixOf({ check: "blocked", ok: false, rule: blocking }, person), { kind: "edit", rule: blocking });
  assert.deepEqual(fixOf({ check: "blocked", ok: false, rule: rule("key", "tok", "none") }, token), { kind: "owner" });
  assert.deepEqual(fixOf({ check: "whitelist", ok: false, serverIds: [], narrowsOnly: false }, { kind: "key", narrowsOnly: false }), {
    kind: "keyServers",
  });
  assert.deepEqual(fixOf({ check: "credentials", ok: false, mode: "company", fallback: "none", missing: "company" }, person), {
    kind: "connection",
  });
  assert.deepEqual(fixOf({ check: "credentials", ok: false, mode: "person", fallback: "none", missing: "personal" }, person), {
    kind: "none",
  });
  assert.deepEqual(fixOf({ check: "enabled", ok: true }, person), { kind: "none" });
});

function token(change: Partial<McpTokenView> = {}): McpTokenView {
  return {
    id: "t1",
    kind: "mcp",
    name: "Cursor",
    prefix: "sk-mcp-ab",
    owner: { kind: "self", label: "Ana" },
    servers: [{ serverId: "s1", name: "GitHub", access: "read" }],
    systemPermissions: [],
    knowledgeBases: [],
    allowedIps: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    lastUsedAt: "",
    expiresAt: "",
    status: "active",
    ...change,
  };
}

function grant(change: Partial<OAuthGrantView> = {}): OAuthGrantView {
  return {
    id: "g1",
    clientName: "Claude Code",
    clientId: "client-1",
    clientVerified: false,
    userName: "ben",
    own: false,
    targetKind: "self",
    targetName: "ben",
    company: "",
    endpoint: { kind: "server", serverId: "s1" },
    servers: [{ id: "s1", name: "GitHub", access: "write" }],
    knowledgeBases: [],
    createdAt: "2026-12-05T00:00:00.000Z",
    lastUsedAt: "2026-12-06T00:00:00.000Z",
    expiresAt: "2027-01-05T00:00:00.000Z",
    ...change,
  };
}

test("tokens and connected apps become one client list", () => {
  const rows = clientRows([token()], [grant()]);
  assert.deepEqual(
    rows.map((row) => row.key),
    ["oauth:g1", "token:t1"],
  );
  const app = rows[0]!;
  assert.equal(app.kind, "oauth");
  assert.equal(app.own, false);
  assert.deepEqual(app.owner, { kind: "user", name: "ben" });
  assert.equal(app.approvedBy, "ben");
  assert.deepEqual(app.endpoints, [{ id: "server:s1", kind: "server", name: "GitHub" }]);
  assert.equal(app.level, "write");
  const own = rows[1]!;
  assert.equal(own.own, true);
  assert.equal(own.level, "read");
  assert.equal(grantRow(grant({ endpoint: { kind: "kb" } })).endpoints[0]?.kind, "kbAll");
  assert.equal(grantRow(grant({ endpoint: null })).endpoints[0]?.kind, "removed");
  assert.equal(
    tokenRow(
      token({
        servers: [
          { serverId: "s1", name: "GitHub", access: "read" },
          { serverId: "s2", name: "", access: "all" },
        ],
        systemPermissions: ["spend:read"],
      }),
    )
      .endpoints.map((endpoint) => endpoint.kind)
      .join(","),
    "server,removed,system",
  );
});

test("client levels collapse to one value or mixed", () => {
  assert.equal(levelOf([]), null);
  assert.equal(levelOf(["read", "read"]), "read");
  assert.equal(levelOf(["read", "all"]), "mixed");
});

test("client search and kind filter work together", () => {
  const [app, own] = clientRows([token()], [grant()]);
  assert.equal(matchesClient(app!, "token", ""), false);
  assert.equal(matchesClient(app!, "oauth", "claude"), true);
  assert.equal(matchesClient(own!, "all", "github"), true);
  assert.equal(matchesClient(own!, "all", "slack"), false);
});

test("token levels never exceed the ceiling and pin the first useful level", () => {
  assert.deepEqual(grantLevelsUpTo("write"), ["read", "write"]);
  assert.deepEqual(grantLevelsUpTo("none"), []);
  assert.equal(pinnedLevel({ level: "all", usefulFrom: "write" }), "write");
  assert.equal(pinnedLevel({ level: "read", usefulFrom: "all" }), "read");
  assert.equal(pinnedLevel({ level: "none", usefulFrom: "none" }), null);
});

test("every diagnosis message renders in both locales without missing values", async () => {
  const steps: McpDiagnosisStep[] = [
    { check: "enabled", ok: false },
    { check: "whitelist", ok: true, serverIds: ["s1"], narrowsOnly: false },
    { check: "default", ok: false, usesDefault: true, defaultAccess: "none" },
    { check: "blocked", ok: true, rule: null },
    { check: "level", ok: true, level: "all", limitedBy: null, catalogCount: 3, reachable: 3 },
    { check: "level", ok: false, level: "read", limitedBy: { kind: "rule", rule: rule("team", "ops", "read") }, catalogCount: 3, reachable: 0 },
    { check: "allowlist", ok: false, restricted: true, allowed: 0 },
    { check: "credentials", ok: true, mode: "shared", fallback: "none", missing: null },
    { check: "company", ok: true, companyId: "acme" },
    { check: "ready", ok: false, level: "none", tools: [] },
  ];
  for (const locale of ["en", "de"]) {
    const messages = { McpAccess: JSON.parse(await readFile(`lang/${locale}/McpAccess.json`, "utf8")) };
    const errors: string[] = [];
    const t = createTranslator({ locale, messages, namespace: "McpAccess", onError: (error) => errors.push(error.message) });
    for (const step of steps) {
      const message = stepMessage(step);
      const text = t(`why.step.${message.id}`, message.values);
      assert.ok(text.length > 0 && !text.includes("{"), `${locale} ${message.id}: ${text}`);
    }
    assert.deepEqual(errors, []);
  }
});
