import assert from "node:assert/strict";
import { test } from "bun:test";
import { ZodError, z } from "zod";
import { withAuditSource } from "@/lib/audit";
import { AuthError } from "@/lib/auth/errors";
import { COMPANY_PERMISSIONS, permissions as ALL_PERMISSIONS } from "@/lib/auth/permissions";
import { ApiProblem } from "@/lib/http/problem";
import { checkSystemPermissions, companyCapped, systemPermissionChoices } from "@/lib/mcp/system/access";
import { NO_SYSTEM_ACCESS_INSTRUCTIONS, runSystemTool, systemEndpointTools, systemToolCard, toolErrorText } from "@/lib/mcp/system/endpoint";
import type { SystemActor } from "@/lib/mcp/system/access";
import { intersectSystemPermissions, SYSTEM_MCP_CATALOG, SYSTEM_MCP_PERMISSIONS, systemPermissionList } from "@/lib/mcp/system/permissions";
import { SYSTEM_TOOLS, systemToolsFor } from "@/lib/mcp/system/registry";
import { defineTool, paginate } from "@/lib/mcp/system/tool-kit";
import { invitationLink, invitationMail } from "@/lib/auth/invitation-mail";
import type { Row } from "@/lib/db/types";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import type { JsonMap } from "@/types/gateway";

function session(
  permissions: readonly Permission[],
  orgId: string | null = null,
  secondFactor: AuthenticatedSession["secondFactor"] = "TOTP",
): AuthenticatedSession {
  return {
    error: false,
    sessionId: "s",
    user: { id: "user-1", username: "ada", email: "ada@example.test", orgId } as Row<"User">,
    isOwner: false,
    role: null,
    permissions: [...permissions],
    secondFactor,
    ipAddress: null,
    userAgent: null,
  };
}

const failsWith = (code: string) => (err: unknown) => err instanceof Error && err.message === code;

test("the system permission set excludes content, credentials, settings, and role administration", () => {
  for (const permission of [
    "logs:content",
    "settings:read",
    "settings:manage",
    "roles:manage",
    "users:security",
    "integrations:credentials",
  ] as Permission[]) {
    assert.ok(!SYSTEM_MCP_PERMISSIONS.includes(permission), permission);
  }
  assert.equal(new Set(SYSTEM_MCP_PERMISSIONS).size, SYSTEM_MCP_CATALOG.length);
  assert.ok(SYSTEM_MCP_PERMISSIONS.every((permission) => ALL_PERMISSIONS.includes(permission)));
});

test("effective permissions are the token subset intersected with the account's current role", () => {
  assert.deepEqual(intersectSystemPermissions(["tenancy:read", "keys:manage", "logs:content", "bogus"], ["tenancy:read", "logs:content"]), [
    "tenancy:read",
  ]);
  assert.deepEqual(intersectSystemPermissions("tenancy:read", ["tenancy:read"]), []);
  assert.deepEqual(systemPermissionList(["users:read", "tenancy:read", "tenancy:read"]), ["tenancy:read", "users:read"]);
  const company = companyCapped(ALL_PERMISSIONS, "org-a");
  assert.ok(company.every((permission) => (COMPANY_PERMISSIONS as readonly Permission[]).includes(permission)));
  assert.ok(!company.includes("users:read"));
  assert.deepEqual(companyCapped(["users:read"], null), ["users:read"]);
});

test("the picker offers only what the account holds, and only to interactive console sessions", () => {
  const admin = session(["tenancy:read", "users:read", "logs:content", "settings:manage"]);
  assert.deepEqual(
    systemPermissionChoices(admin).map((choice) => choice.permission),
    ["tenancy:read", "users:read"],
  );
  assert.deepEqual(
    systemPermissionChoices(session(["tenancy:read", "users:read"], "org-a")).map((choice) => choice.permission),
    ["tenancy:read"],
  );
  assert.deepEqual(systemPermissionChoices(session(["tenancy:read"], null, "MANAGEMENT_KEY")), []);
  assert.deepEqual(systemPermissionChoices(session(["tenancy:read"], null, "MCP_TOKEN")), []);

  const self = { kind: "self" } as const;
  assert.deepEqual(checkSystemPermissions(admin, undefined, self), []);
  assert.deepEqual(checkSystemPermissions(admin, ["users:read", "tenancy:read"], self), ["tenancy:read", "users:read"]);
  assert.throws(
    () => checkSystemPermissions(admin, ["keys:manage"], self),
    (err: unknown) => err instanceof AuthError && err.code === "FORBIDDEN",
  );
  assert.throws(() => checkSystemPermissions(admin, ["logs:content"], self), failsWith("VALIDATION"));
  assert.throws(() => checkSystemPermissions(admin, "tenancy:read", self), failsWith("VALIDATION"));
  assert.throws(() => checkSystemPermissions(admin, ["tenancy:read"], { kind: "member", id: "m" }), failsWith("VALIDATION"));
});

test("every tool has a unique area_verb_object name, a strict object schema, and honest annotations", () => {
  const names = SYSTEM_TOOLS.map((tool) => tool.name);
  assert.equal(new Set(names).size, names.length);
  for (const tool of SYSTEM_TOOLS) {
    assert.match(tool.name, /^[a-z]+_[a-z]+(_[a-z]+)*$/, tool.name);
    assert.ok(tool.name.startsWith(`${tool.area}_`), tool.name);
    assert.ok(tool.name.length <= 64);
    assert.ok(
      tool.permissions.every((permission) => SYSTEM_MCP_PERMISSIONS.includes(permission)),
      tool.name,
    );
    const card = systemToolCard(tool);
    const schema = card.inputSchema as JsonMap;
    assert.equal(schema.type, "object", tool.name);
    assert.equal(schema.$schema, undefined);
    assert.equal(schema.additionalProperties, false, tool.name);
    const annotations = card.annotations as JsonMap;
    assert.equal(annotations.readOnlyHint, tool.readOnly);
    const required = (schema.required as string[] | undefined) ?? [];
    if (tool.destructive) {
      assert.equal(tool.readOnly, false);
      assert.equal(annotations.destructiveHint, true);
      assert.ok(required.includes("confirm"), `${tool.name} must require confirm`);
    } else {
      assert.ok(!required.includes("confirm"), tool.name);
    }
    if (!tool.readOnly) assert.ok(tool.permissions.length > 0 || tool.allowed, tool.name);
  }
  for (const name of [
    "manage_revoke_key",
    "manage_rotate_key",
    "manage_delete_model",
    "manage_set_model_deployments",
    "manage_delete_markup",
    "structure_delete_node",
    "structure_block_user",
    "manage_set_mcp_assignments",
  ]) {
    assert.ok(SYSTEM_TOOLS.find((tool) => tool.name === name)?.destructive, name);
  }
});

test("tools/list shows only what the permissions allow right now, and platform tools stay out of company scope", () => {
  const names = (list: Permission[], orgId: string | null = null) => systemToolsFor(session(list, orgId)).map((tool) => tool.name);
  assert.deepEqual(names([]), ["hub_get_context"]);
  const reader = names(["tenancy:read", "spend:read"]);
  assert.ok(reader.includes("structure_list_people") && reader.includes("usage_get_summary"));
  assert.ok(!reader.some((name) => SYSTEM_TOOLS.find((tool) => tool.name === name)?.readOnly === false));
  assert.ok(!names(["tenancy:manage"]).includes("structure_create_person"));
  assert.ok(names(["tenancy:read", "tenancy:manage"]).includes("structure_create_person"));
  assert.ok(names(["users:read"]).includes("structure_list_users"));
  assert.ok(!names(["users:read"], "org-a").includes("structure_list_users"));
  assert.ok(!names(["models:read"], "org-a").includes("catalog_list_models"));
  assert.ok(names(["mcp:manage"]).includes("manage_set_mcp_assignments"));
  assert.ok(!names(["mcp:install"]).includes("manage_set_mcp_assignments"));
  assert.ok(names(["mcp:install"], "org-a").includes("manage_set_mcp_assignments"));
  const platformOnly = [
    "models:manage",
    "providers:manage",
    "pricing:read",
    "pricing:manage",
    "budgets:manage",
    "users:manage",
    "models:read",
  ] as Permission[];
  const platform = names(platformOnly);
  for (const name of [
    "catalog_list_deployments",
    "manage_create_model",
    "manage_update_model",
    "manage_set_model_deployments",
    "manage_update_provider",
    "manage_import_provider_models",
    "catalog_list_markups",
    "manage_create_markup",
    "manage_set_budget_alerts",
    "structure_list_roles",
    "structure_create_user",
    "structure_set_user_role",
  ]) {
    assert.ok(platform.includes(name), name);
  }
  const company = names(platformOnly, "org-a");
  assert.ok(!company.some((name) => /model|provider|markup|budget_alerts|role|create_user/.test(name)), company.join(","));
  assert.ok(!names(["models:read", "providers:read"]).some((name) => name.includes("provider") && name.startsWith("manage_")));
});

test("no system tool accepts credentials or passwords, and provider-bound deployments keep the provider address", () => {
  for (const tool of SYSTEM_TOOLS) {
    const json = JSON.stringify(systemToolCard(tool).inputSchema);
    assert.ok(!/"(api_key|apiKey|credentials?|vertex|sign_in|password)":/.test(json), tool.name);
  }
  const provider = SYSTEM_TOOLS.find((tool) => tool.name === "manage_update_provider")!;
  assert.equal(provider.input.safeParse({ id: "p", base_url: "https://attacker.example" }).success, false);
  assert.equal(provider.input.safeParse({ id: "p", enabled: false, max_concurrency: 4 }).success, true);
  const deployments = SYSTEM_TOOLS.find((tool) => tool.name === "manage_set_model_deployments")!;
  const parse = (dep: JsonMap) => deployments.input.safeParse({ alias: "m", confirm: true, deployments: [dep] }).success;
  assert.equal(parse({ provider_id: "p", model: "x", base_url: "https://attacker.example" }), false);
  assert.equal(parse({ provider_id: "p", model: "x", kind: "anthropic" }), false);
  assert.equal(parse({ provider_id: "p", model: "x" }), true);
  assert.equal(parse({ model: "x", base_url: "http://127.0.0.1:8080", kind: "openai_compat" }), true);
});

test("creating a user takes no password and sends an invitation link instead of returning a secret", () => {
  const tool = SYSTEM_TOOLS.find((candidate) => candidate.name === "structure_create_user")!;
  const email = "new.user" + "@" + "example.test";
  assert.equal(tool.input.safeParse({ username: "new-user", email, role_id: "role-1" }).success, true);
  assert.equal(tool.input.safeParse({ username: "new-user", email, role_id: "role-1", password: "Example-passw0rd-value" }).success, false);
  assert.match(tool.description, /invitation/);
  assert.match(tool.description, /No password or link is returned/);
  assert.doesNotMatch(tool.description, /temporary/i);
  const token = "a".repeat(64);
  const link = invitationLink(token, "https://hub.example.test/console");
  assert.equal(link.toString(), `https://hub.example.test/account/reset-password?token=${token}`);
  const mail = invitationMail({ to: email, username: "new-user", link });
  assert.equal(mail.to, email);
  assert.match(mail.subject, /invited/);
  assert.ok(mail.text.includes(link.toString()));
  assert.ok(mail.html?.includes(link.toString()));
  assert.match(mail.text, /expires in 7 days/);
  assert.doesNotMatch(`${mail.subject}\n${mail.text}\n${mail.html}`, /temporary/i);
  for (const code of ["MAIL_DISABLED", "INVITATION_NOT_SENT"]) {
    assert.match(toolErrorText(new Error(code)).text, new RegExp(`^${code}: `));
  }
});

function slowTool(readOnly: boolean, ran: { started: number; finished: number }) {
  return defineTool({
    name: readOnly ? "test_read" : "test_write",
    area: "hub",
    title: "Slow",
    description: "Slow",
    input: z.strictObject({}),
    permissions: [],
    readOnly,
    async run() {
      ran.started += 1;
      await new Promise((resolve) => setTimeout(resolve, 80));
      ran.finished += 1;
      return { summary: "done", data: { done: true } };
    },
  });
}

test("read tools time out, write tools always report the real result, and nothing starts after the request ended", async () => {
  const actor: SystemActor = { session: session(["tenancy:read"]), keyId: "k", keyKind: "mcp", companyId: null };
  const live = new AbortController().signal;

  const read = { started: 0, finished: 0 };
  const timedOut = await runSystemTool(actor, slowTool(true, read), {}, live, "2025-06-18", 10);
  assert.equal(timedOut.isError, true);
  assert.match((timedOut.content as JsonMap[])[0].text as string, /^TIMEOUT: The read tool/);

  const write = { started: 0, finished: 0 };
  const finished = await runSystemTool(actor, slowTool(false, write), {}, live, "2025-06-18", 10);
  assert.equal(finished.isError, false);
  assert.deepEqual(finished.structuredContent, { done: true });
  assert.deepEqual(write, { started: 1, finished: 1 });

  const ending = new AbortController();
  const pending = runSystemTool(actor, slowTool(false, write), {}, ending.signal, "2025-06-18", 10);
  ending.abort();
  const completed = await pending;
  assert.equal(completed.isError, false);
  assert.deepEqual(write, { started: 2, finished: 2 });

  const ended = new AbortController();
  ended.abort();
  const cancelled = await runSystemTool(actor, slowTool(false, write), {}, ended.signal, "2025-06-18", 10);
  assert.equal(cancelled.isError, true);
  assert.match((cancelled.content as JsonMap[])[0].text as string, /^CANCELLED: .*Nothing was changed/);
  assert.deepEqual(write, { started: 2, finished: 2 });
});

test("a caller without system access sees no tools and an explanation", async () => {
  const tools = systemEndpointTools(null, async () => "");
  assert.deepEqual(await tools.list(new AbortController().signal), []);
  assert.equal(await tools.instructions!(), NO_SYSTEM_ACCESS_INSTRUCTIONS);
  await assert.rejects(tools.call("hub_get_context", {}, new AbortController().signal), /Unknown tool/);
  assert.deepEqual(tools.info, { name: "llmhub-system", title: "LLM Hub", version: tools.info.version });
});

test("tool errors become short codes without internals", () => {
  assert.deepEqual(toolErrorText(new Error("NOT_FOUND")), { code: "NOT_FOUND", text: "NOT_FOUND: Resource not found" });
  assert.equal(toolErrorText(new AuthError("FORBIDDEN")).text, "FORBIDDEN: Permission denied");
  assert.equal(toolErrorText(new ApiProblem("NOT_FOUND", "key not found")).text, "NOT_FOUND: key not found");
  const zod = z.strictObject({ id: z.string() }).safeParse({});
  assert.ok(!zod.success);
  assert.match(toolErrorText(new ZodError(zod.error.issues)).text, /^VALIDATION: id: /);
  const internal = toolErrorText(new Error("connect ECONNREFUSED 10.0.0.1:5432 password=hunter2"));
  assert.equal(internal.code, "INTERNAL_ERROR");
  assert.ok(!internal.text.includes("hunter2"));
});

test("audit rows written by a system tool name the MCP channel", () => {
  const source = { channel: "mcp" as const, keyId: "k", keyKind: "oauth" as const, tool: "manage_create_key" };
  assert.deepEqual(withAuditSource({ alias: "a" }, source), { alias: "a", via: source });
  assert.deepEqual(withAuditSource(undefined, source), { via: source });
  assert.deepEqual(withAuditSource(["x"], source), { value: ["x"], via: source });
  assert.deepEqual(withAuditSource({ alias: "a" }, undefined), { alias: "a" });
});

test("pagination walks with an opaque cursor", () => {
  const rows = Array.from({ length: 7 }, (_, index) => index);
  assert.deepEqual(paginate(rows, { limit: 3 }), { items: [0, 1, 2], total: 7, next_cursor: "3" });
  assert.deepEqual(paginate(rows, { cursor: "6", limit: 3 }), { items: [6], total: 7, next_cursor: null });
});
