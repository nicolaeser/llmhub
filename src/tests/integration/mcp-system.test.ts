import { capturedMail } from "./support/smtp-capture";
import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import { NextRequest } from "next/server";
import db from "@/lib/db/prisma";
import { digest } from "@/lib/crypto";
import { env } from "@/lib/env";
import { POST as resetPassword } from "@/app/internal-api/account/reset-password/route";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { AuthError } from "@/lib/auth/errors";
import { verifyPassword } from "@/lib/auth/password";
import { stopLocalCatalogTasks } from "@/lib/gateway/catalog/catalog-tasks";
import { getEnterprise } from "@/lib/settings/enterprise";
import { gateRequest } from "@/lib/gateway/access/gate";
import { GateError } from "@/lib/gateway/errors";
import { keyPrincipal } from "@/lib/gateway/access/principal";
import { createMcpToken, issueMcpAccessKey } from "@/lib/mcp/access-tokens";
import { McpEndpointError, type McpEndpointTools } from "@/lib/mcp/endpoint";
import { systemMcpAvailable, systemMcpToolCount } from "@/lib/mcp/system/access";
import { NO_SYSTEM_ACCESS_INSTRUCTIONS, systemMcpTools } from "@/lib/mcp/system/endpoint";
import type { Permission } from "@/types/auth";
import type { JsonMap, Principal } from "@/types/gateway";
import { closeDatabase, uniqueName } from "./support/database";
import { preserveSetting, sessionOf, TestData } from "./support/fixtures";

afterAll(closeDatabase);

const SYSTEM = { kind: "system" } as const;
const MODERN = "2025-06-18";
const forbidden = (err: unknown) => err instanceof AuthError && err.code === "FORBIDDEN";
const failsWith = (code: string) => (err: unknown) => err instanceof Error && err.message === code;

function gate(secret: string): Promise<Principal> {
  return gateRequest(new Request("http://hub.local/api/v1/mcpsys", { method: "POST", headers: { authorization: `Bearer ${secret}` } }));
}

async function toolsOf(principal: Principal): Promise<McpEndpointTools> {
  const tools = await systemMcpTools(principal, SYSTEM);
  assert.ok(tools);
  return tools;
}

async function names(principal: Principal): Promise<string[]> {
  const tools = await toolsOf(principal);
  return (await tools.list(new AbortController().signal)).map((tool) => String(tool.name));
}

async function call(principal: Principal, name: string, args: JsonMap = {}): Promise<JsonMap> {
  return (await toolsOf(principal)).call(name, args, new AbortController().signal, MODERN);
}

function text(result: JsonMap): string {
  return ((result.content as JsonMap[])[0]?.text as string) ?? "";
}

function items(result: JsonMap): JsonMap[] {
  assert.equal(result.isError, false, text(result));
  return (result.structuredContent as { items: JsonMap[] }).items;
}

async function roleWith(permissions: Permission[]) {
  return db.orm.public.Role.create({ name: uniqueName("role"), permissions });
}

async function withRole(userId: string, roleId: string) {
  const user = await db.orm.public.User.where({ id: userId }).update({ roleId });
  assert.ok(user);
  return user;
}

test("mcpsys tools follow the token's account, its current role, and its company", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  try {
    const [orgA, orgB] = [await data.org(), await data.org()];
    const [memberA, memberB] = [await data.member(orgA.id), await data.member(orgB.id)];
    const role = await roleWith(["keys:read", "keys:manage", "tenancy:read", "spend:read", "mcp:connect"]);
    roleIds.push(role.id);
    const created = await data.user({ orgId: orgA.id });
    const userA = await withRole(created.id, role.id);
    const session = sessionOf(userA, { permissions: role.permissions as Permission[] });
    const create = (extra: Record<string, unknown>) =>
      runAsPrincipal(session, () => createMcpToken({ name: uniqueName("sys"), target: { kind: "self" }, servers: [], ...extra }));

    await assert.rejects(create({ systemPermissions: ["users:read"] }), forbidden);
    await assert.rejects(create({ systemPermissions: ["logs:content"] }), failsWith("VALIDATION"));
    await assert.rejects(create({ systemPermissions: [] }), failsWith("VALIDATION"));
    await assert.rejects(
      issueMcpAccessKey({
        kind: "mcp",
        name: uniqueName("member-sys"),
        orgId: orgA.id,
        memberId: memberA.id,
        userId: userA.id,
        serverIds: [],
        access: {},
        systemPermissions: ["tenancy:read"],
        actor: userA.id,
      }),
      failsWith("VALIDATION"),
    );

    const issued = await create({ systemPermissions: ["tenancy:read", "keys:manage", "keys:read"] });
    assert.deepEqual(issued.token.systemPermissions, ["keys:read", "keys:manage", "tenancy:read"]);
    const principal = await gate(issued.secret);
    assert.equal(await systemMcpAvailable(principal), true);

    const listed = await names(principal);
    for (const name of ["hub_get_context", "structure_list_people", "manage_create_key", "manage_revoke_key", "usage_list_budgets"]) {
      assert.ok(listed.includes(name), name);
    }
    for (const name of [
      "usage_get_summary",
      "structure_list_users",
      "catalog_list_models",
      "manage_set_model_enabled",
      "structure_create_person",
    ]) {
      assert.ok(!listed.includes(name), name);
    }
    assert.equal(await systemMcpToolCount(principal), listed.length);

    const tools = await toolsOf(principal);
    assert.match(await tools.instructions!(), new RegExp(`company ${orgA.alias}`));
    const context = await call(principal, "hub_get_context");
    assert.deepEqual((context.structuredContent as JsonMap).scope, { kind: "company", id: orgA.id, alias: orgA.alias });

    const people = items(await call(principal, "structure_list_people", { limit: 100 })).map((row) => row.id);
    assert.ok(people.includes(memberA.id));
    assert.ok(!people.includes(memberB.id));
    assert.equal(items(await call(principal, "structure_list_companies")).length, 1);

    const keyB = await data.key({ orgId: orgB.id });
    const unconfirmed = await call(principal, "manage_revoke_key", { id: keyB.id });
    assert.equal(unconfirmed.isError, true);
    assert.match(text(unconfirmed), /^VALIDATION: confirm: set confirm to true/);
    const crossCompany = await call(principal, "manage_revoke_key", { id: keyB.id, confirm: true });
    assert.equal(crossCompany.isError, true);
    assert.match(text(crossCompany), /^NOT_FOUND/);
    assert.ok(await db.orm.public.VirtualKey.where({ id: keyB.id }).first());
    assert.match(text(await call(principal, "manage_revoke_key", { id: issued.token.id, confirm: true })), /^NOT_FOUND/);

    const made = await call(principal, "manage_create_key", { alias: uniqueName("via-mcp").slice(0, 60) });
    assert.equal(made.isError, false, text(made));
    const madeKey = made.structuredContent as { id: string; key: string; org_id: string };
    assert.ok(madeKey.key.startsWith("sk-"));
    assert.equal(madeKey.org_id, orgA.id);
    const listing = await call(principal, "manage_list_keys", { limit: 100 });
    assert.ok(items(listing).some((row) => row.id === madeKey.id));
    assert.ok(items(listing).every((row) => !("key" in row)));
    assert.ok(!text(listing).includes(madeKey.key));
    const stored = await db.orm.public.VirtualKey.where({ id: madeKey.id }).select("hash").firstOrThrow();
    assert.ok(!text(listing).includes(stored.hash));

    const audit = await db.orm.public.GatewayAuditLog.where({ objectId: madeKey.id, action: "key.create" }).firstOrThrow();
    assert.equal(audit.actor, userA.id);
    assert.deepEqual(JSON.parse(audit.afterJson).via, { channel: "mcp", keyId: issued.token.id, keyKind: "mcp", tool: "manage_create_key" });

    const revoked = await call(principal, "manage_revoke_key", { id: madeKey.id, confirm: true });
    assert.equal(revoked.isError, false, text(revoked));
    assert.equal(await db.orm.public.VirtualKey.where({ id: madeKey.id }).first(), null);

    await db.orm.public.Role.where({ id: role.id }).updateAndCount({ permissions: ["keys:read", "tenancy:read"] });
    const narrowed = await gate(issued.secret);
    const remaining = await names(narrowed);
    assert.ok(!remaining.includes("manage_create_key"));
    assert.ok(remaining.includes("manage_list_keys"));
    await assert.rejects(
      call(narrowed, "manage_create_key", { alias: "late" }),
      (err: unknown) => err instanceof McpEndpointError && /Unknown tool/.test(err.message),
    );

    await db.orm.public.Role.where({ id: role.id }).updateAndCount({ permissions: ["spend:read"] });
    assert.deepEqual(await names(await gate(issued.secret)), []);

    await db.orm.public.Role.where({ id: role.id }).updateAndCount({ permissions: ["tenancy:read"] });
    await db.orm.public.User.where({ id: userA.id }).updateAndCount({ blocked: true });
    await assert.rejects(gate(issued.secret), (err: unknown) => err instanceof GateError && err.status === 401);
    const stale = await keyPrincipal(issued.token.id);
    if (stale) assert.deepEqual(await names(stale), []);

    await db.orm.public.User.where({ id: userA.id }).updateAndCount({ blocked: false });
    const apiKey = await data.key({ userId: userA.id, orgId: orgA.id });
    await db.orm.public.VirtualKey.where({ id: apiKey.id }).updateAndCount({ systemPermissions: ["tenancy:read"] });
    const apiPrincipal = await keyPrincipal(apiKey.id);
    assert.ok(apiPrincipal);
    assert.deepEqual(await names(apiPrincipal), []);
    assert.equal(await (await toolsOf(apiPrincipal)).instructions!(), NO_SYSTEM_ACCESS_INSTRUCTIONS);
    assert.equal(await systemMcpAvailable(apiPrincipal), false);
  } finally {
    await data.cleanup();
    await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});

test("platform accounts see every company, OAuth grants carry system access, and company tokens stay in their company", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  try {
    const [orgA, orgB] = [await data.org(), await data.org()];
    const [memberA, memberB] = [await data.member(orgA.id), await data.member(orgB.id)];
    const role = await roleWith(["tenancy:read", "users:read"]);
    roleIds.push(role.id);
    const created = await data.user();
    const admin = await withRole(created.id, role.id);

    const platform = await issueMcpAccessKey({
      kind: "oauth",
      name: uniqueName("oauth-sys"),
      orgId: null,
      userId: admin.id,
      serverIds: [],
      access: {},
      systemPermissions: ["tenancy:read", "users:read", "keys:manage"],
      actor: admin.id,
    });
    const oauth = await keyPrincipal(platform.keyId);
    assert.ok(oauth);
    const listed = await names(oauth);
    assert.ok(listed.includes("structure_list_users"));
    assert.ok(!listed.includes("manage_create_key"));
    const people = items(await call(oauth, "structure_list_people", { limit: 100, search: "it-member" })).map((row) => row.id);
    assert.ok(people.includes(memberA.id) && people.includes(memberB.id));

    const owner = await data.user({ isOwner: true });
    const scoped = await issueMcpAccessKey({
      kind: "mcp",
      name: uniqueName("owner-company"),
      orgId: orgA.id,
      userId: owner.id,
      serverIds: [],
      access: {},
      systemPermissions: ["tenancy:read", "users:read"],
      actor: owner.id,
    });
    const company = await keyPrincipal(scoped.keyId);
    assert.ok(company);
    const companyTools = await names(company);
    assert.ok(!companyTools.includes("structure_list_users"));
    const visible = items(await call(company, "structure_list_people", { limit: 100 })).map((row) => row.id);
    assert.ok(visible.includes(memberA.id));
    assert.ok(!visible.includes(memberB.id));
  } finally {
    await data.cleanup();
    await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});

test("platform tokens manage models, provider settings, markups, alerts, and console users without credentials or escalation", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  const providerIds: string[] = [];
  const alias = uniqueName("mcpsys-model");
  const restoreEnterprise = await preserveSetting("enterprise");
  try {
    const org = await data.org();
    const held: Permission[] = [
      "models:read",
      "models:manage",
      "providers:read",
      "providers:manage",
      "pricing:read",
      "pricing:manage",
      "budgets:manage",
      "users:read",
      "users:manage",
      "tenancy:read",
    ];
    const adminRole = await roleWith([...held, "settings:read"]);
    const small = await roleWith(["tenancy:read"]);
    const smaller = await roleWith(["users:read"]);
    const big = await roleWith(["tenancy:read", "settings:manage"]);
    roleIds.push(adminRole.id, small.id, smaller.id, big.id);
    const admin = await withRole((await data.user()).id, adminRole.id);
    const issued = await issueMcpAccessKey({
      kind: "mcp",
      name: uniqueName("platform-sys"),
      orgId: null,
      userId: admin.id,
      serverIds: [],
      access: {},
      systemPermissions: held,
      actor: admin.id,
    });
    const principal = await keyPrincipal(issued.keyId);
    assert.ok(principal);

    const sealed = "sealed-upstream-credential-example";
    const [provider, other] = await Promise.all(
      ["mcpsys-p", "mcpsys-q"].map((name) =>
        db.orm.public.ProviderConnection.create({
          name: uniqueName(name),
          kind: "openai_compat",
          baseUrl: "https://upstream.example/v1",
          apiKey: sealed,
        }),
      ),
    );
    providerIds.push(provider.id, other.id);

    const refusedUrl = await call(principal, "manage_update_provider", { id: provider.id, base_url: "https://attacker.example" });
    assert.match(text(refusedUrl), /^VALIDATION/);
    const updated = await call(principal, "manage_update_provider", {
      id: provider.id,
      name: "renamed-by-mcp",
      enabled: false,
      max_concurrency: 3,
    });
    assert.equal(updated.isError, false, text(updated));
    assert.ok(!text(updated).includes(sealed));
    const providerRow = await db.orm.public.ProviderConnection.where({ id: provider.id }).firstOrThrow();
    assert.deepEqual(
      {
        name: providerRow.name,
        enabled: providerRow.enabled,
        max: providerRow.maxConcurrency,
        url: providerRow.baseUrl,
        key: providerRow.apiKey,
      },
      { name: "renamed-by-mcp", enabled: false, max: 3, url: "https://upstream.example/v1", key: sealed },
    );

    const unsafe = await call(principal, "manage_create_model", {
      alias,
      deployments: [{ provider_id: provider.id, model: "gpt-x", base_url: "https://attacker.example" }],
    });
    assert.match(text(unsafe), /^VALIDATION: deployments\.0\.base_url/);
    assert.equal(await db.orm.public.ModelGroup.where({ alias }).first(), null);
    const created = await call(principal, "manage_create_model", {
      alias,
      display_name: "Via MCP",
      deployments: [
        { provider_id: provider.id, model: "gpt-x" },
        { model: "local-x", base_url: "http://127.0.0.1:9/v1" },
      ],
    });
    assert.equal(created.isError, false, text(created));
    const stored = await db.orm.public.Deployment.where({ groupAlias: alias })
      .orderBy((dep) => dep.model.asc())
      .all();
    assert.deepEqual(
      stored.map((dep) => [dep.model, dep.providerId, dep.baseUrl, dep.kind]),
      [
        ["gpt-x", provider.id, "", "openai_compat"],
        ["local-x", null, "http://127.0.0.1:9/v1", "openai_compat"],
      ],
    );
    const [served, local] = stored;
    assert.ok(served && local);
    await db.orm.public.Deployment.where({ id: served.id }).updateAndCount({ baseUrl: "https://regional.upstream.example/v1" });

    const renamed = await call(principal, "manage_update_model", { alias, display_name: "Renamed", num_retries: 2 });
    assert.equal(renamed.isError, false, text(renamed));
    assert.equal((await db.orm.public.Deployment.where({ groupAlias: alias }).aggregate((aggregate) => ({ rows: aggregate.count() }))).rows, 2);

    const listed = items(await call(principal, "catalog_list_deployments", { alias }));
    assert.deepEqual(listed.map((row) => row.id).sort(), [served.id, local.id].sort());

    const unconfirmed = await call(principal, "manage_set_model_deployments", { alias, deployments: [] });
    assert.match(text(unconfirmed), /^VALIDATION: confirm/);
    const replaced = await call(principal, "manage_set_model_deployments", {
      alias,
      confirm: true,
      deployments: [
        { id: served.id, provider_id: provider.id, model: "gpt-x", weight: 3 },
        { id: local.id, provider_id: other.id, model: "gpt-y" },
      ],
    });
    assert.equal(replaced.isError, false, text(replaced));
    const after = await db.orm.public.Deployment.where({ groupAlias: alias }).all();
    const byId = new Map(after.map((dep) => [dep.id, dep]));
    assert.equal(after.length, 2);
    assert.deepEqual([byId.get(served.id)?.baseUrl, byId.get(served.id)?.weight], ["https://regional.upstream.example/v1", 3]);
    assert.deepEqual([byId.get(local.id)?.providerId, byId.get(local.id)?.baseUrl], [other.id, ""]);
    const audit = await db.orm.public.GatewayAuditLog.where({ objectId: alias, action: "model.update" })
      .orderBy((log) => log.createdAt.desc())
      .firstOrThrow();
    assert.equal(JSON.parse(audit.afterJson).via.tool, "manage_set_model_deployments");

    const markup = await call(principal, "manage_create_markup", { scope: "all", model: alias, percent: 10, note: "mcp" });
    assert.equal(markup.isError, false, text(markup));
    const markupId = (markup.structuredContent as { id: string }).id;
    assert.ok(items(await call(principal, "catalog_list_markups", { limit: 100 })).some((row) => row.id === markupId));
    const raised = await call(principal, "manage_update_markup", { id: markupId, percent: 15 });
    assert.equal((raised.structuredContent as { percent: number }).percent, 15);
    assert.match(text(await call(principal, "manage_delete_markup", { id: markupId })), /^VALIDATION: confirm/);
    assert.equal((await call(principal, "manage_delete_markup", { id: markupId, confirm: true })).isError, false);
    assert.equal(await db.orm.public.PriceMarkup.where({ id: markupId }).first(), null);

    const alerts = await call(principal, "manage_set_budget_alerts", { thresholds: [90, 60, 60] });
    assert.deepEqual((alerts.structuredContent as { thresholds: number[] }).thresholds, [60, 90]);
    assert.deepEqual((await getEnterprise()).budget_alert_thresholds, [60, 90]);

    const roles = items(await call(principal, "structure_list_roles", { limit: 100 }));
    assert.equal(roles.find((row) => row.id === small.id)?.assignable, true);
    assert.equal(roles.find((row) => row.id === big.id)?.assignable, false);
    assert.equal(roles.find((row) => row.id === adminRole.id)?.assignable, false);

    const username = uniqueName("u").slice(0, 30);
    const email = `${username}@example.test`;
    const mailsBefore = capturedMail.length;
    const escalated = await call(principal, "structure_create_user", { username, email, role_id: big.id });
    assert.match(text(escalated), /^INVALID_SCOPE/);
    assert.equal(await db.orm.public.User.where({ email }).first(), null);
    assert.equal(capturedMail.length, mailsBefore);
    const made = await call(principal, "structure_create_user", { username, email, role_id: small.id });
    assert.equal(made.isError, false, text(made));
    const fresh = made.structuredContent as { id: string };
    data.ownUser(fresh.id);
    assert.deepEqual(made.structuredContent, {
      object: "console_user",
      id: fresh.id,
      username,
      email,
      role_id: small.id,
      org_id: null,
      invitation: "sent",
    });
    const invitation = capturedMail.slice(mailsBefore).find((mail) => mail.recipients.includes(email));
    assert.ok(invitation, "the invitation reaches the new user");
    const token = /reset-password\?token=([0-9a-f]{64})/.exec(invitation.data.replace(/=\n/g, "").replace(/=3D/gi, "="))?.[1];
    assert.ok(token, "the invitation carries a set-password link");
    const row = await db.orm.public.User.where({ id: fresh.id }).include("resetTokens").firstOrThrow();
    assert.deepEqual([row.roleId, row.orgId, row.mustChangePassword], [small.id, null, true]);
    assert.deepEqual(
      row.resetTokens.map((entry) => entry.hash),
      [digest(token)],
    );
    assert.ok(row.resetTokens[0]!.expiresAt.getTime() > Date.now() + 6 * 86_400_000);
    const createdAudit = await db.orm.public.GatewayAuditLog.where({ objectId: fresh.id, action: "user.create" }).firstOrThrow();
    for (const exposed of [JSON.stringify(made), createdAudit.afterJson, createdAudit.beforeJson]) {
      assert.doesNotMatch(exposed, /password|secret/i);
      assert.ok(!exposed.includes(token));
      assert.ok(!exposed.includes(row.password));
    }
    assert.equal(JSON.parse(createdAudit.afterJson).invitation, "sent");
    assert.equal(JSON.parse(createdAudit.afterJson).via.tool, "structure_create_user");
    const origin = new URL(env.NEXT_PUBLIC_APP_URL).origin;
    const accepted = await resetPassword(
      new NextRequest(`${origin}/internal-api/account/reset-password`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ token, password: "Invited-pass-5521q" }),
      }),
    );
    assert.deepEqual(await accepted.json(), { ok: true });
    const activated = await db.orm.public.User.where({ id: fresh.id }).firstOrThrow();
    assert.equal(activated.mustChangePassword, false);
    assert.ok(await verifyPassword(activated.password, "Invited-pass-5521q"));

    assert.match(text(await call(principal, "structure_set_user_role", { id: fresh.id, role_id: big.id })), /^INVALID_SCOPE/);
    const moved = await call(principal, "structure_set_user_role", { id: fresh.id, role_id: smaller.id, org_id: org.id });
    assert.equal(moved.isError, false, text(moved));
    const movedRow = await db.orm.public.User.where({ id: fresh.id }).firstOrThrow();
    assert.deepEqual([movedRow.roleId, movedRow.orgId], [smaller.id, org.id]);
    const kept = await call(principal, "structure_set_user_role", { id: fresh.id, role_id: small.id });
    assert.equal(kept.isError, false, text(kept));
    assert.equal((await db.orm.public.User.where({ id: fresh.id }).firstOrThrow()).orgId, org.id);

    assert.match(text(await call(principal, "structure_set_user_role", { id: admin.id, role_id: small.id })), /^CANNOT_SELF/);
    const owner = await data.user({ isOwner: true });
    assert.match(text(await call(principal, "structure_set_user_role", { id: owner.id, role_id: small.id })), /^OWNER_PROTECTED/);
    const strong = await withRole((await data.user()).id, big.id);
    assert.match(text(await call(principal, "structure_set_user_role", { id: strong.id, role_id: small.id })), /^USER_PROTECTED/);
    assert.equal((await db.orm.public.User.where({ id: strong.id }).firstOrThrow()).roleId, big.id);
  } finally {
    stopLocalCatalogTasks();
    await restoreEnterprise();
    await db.orm.public.PriceMarkup.where({ model: alias }).deleteAndCount();
    await db.orm.public.ModelGroup.where({ alias }).deleteAndCount();
    await db.orm.public.ProviderConnection.where((row) => row.id.in(providerIds)).deleteAndCount();
    await db.orm.public.GatewayAuditLog.where((row) => row.objectId.in([alias, ...providerIds])).deleteAndCount();
    await data.cleanup();
    await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});
