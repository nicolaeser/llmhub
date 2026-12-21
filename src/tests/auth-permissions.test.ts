import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  COMPANY_PERMISSIONS,
  effectivePermissions,
  isSubset,
  permissionCatalog,
  permissionList,
  permissions,
  permissionsByDomain,
  roleTemplates,
  sortPermissions,
} from "@/lib/auth/permissions";
import { canGrant, canManage, grantActor } from "@/lib/auth/grants";
import { withChatPermission } from "@/lib/bootstrap/chat-permission";
import {
  companyOf,
  inCompany,
  keyScope,
  keyVisibleTo,
  seesAllResources,
  seesAllSpend,
  spendScope,
} from "@/lib/auth/scope";
import type { AuthenticatedSession, Permission } from "@/types/auth";

function session(
  perms: readonly Permission[],
  isOwner = false,
  orgId: string | null = null,
): AuthenticatedSession {
  return {
    error: false,
    sessionId: "s1",
    user: { id: "u1", orgId } as AuthenticatedSession["user"],
    isOwner,
    role: null,
    permissions: effectivePermissions({ isOwner, rolePermissions: [...perms], orgId }),
    secondFactor: "TOTP",
    ipAddress: null,
    userAgent: null,
  };
}

test("every permission has a domain and level", () => {
  for (const permission of permissions) {
    assert.ok(permissionCatalog[permission].domain, permission);
    assert.ok(permissionCatalog[permission].level, permission);
  }
  assert.equal(
    permissionsByDomain().reduce((sum, group) => sum + group.permissions.length, 0),
    permissions.length,
  );
});

test("role templates only contain catalog permissions", () => {
  for (const [key, list] of Object.entries(roleTemplates)) {
    assert.deepEqual(permissionList([...list]), [...list], key);
  }
  assert.deepEqual([...roleTemplates.admin], permissions);
});

test("every role template may use MCP for itself, company users may hold it, and the owner has it", () => {
  for (const [key, list] of Object.entries(roleTemplates)) assert.equal(list.includes("mcp:connect"), true, key);
  assert.equal(COMPANY_PERMISSIONS.includes("mcp:connect"), true);
  assert.deepEqual(effectivePermissions({ isOwner: false, rolePermissions: ["mcp:connect"], orgId: "org-1" }), ["mcp:connect"]);
  assert.equal(effectivePermissions({ isOwner: true, rolePermissions: [], orgId: null }).includes("mcp:connect"), true);
});

test("every role template may chat, company users may hold it, and the owner has it", () => {
  for (const [key, list] of Object.entries(roleTemplates)) assert.equal(list.includes("chat:use"), true, key);
  assert.deepEqual(permissionCatalog["chat:use"], { domain: "tools", level: "work" });
  assert.equal(COMPANY_PERMISSIONS.includes("chat:use"), true);
  assert.deepEqual(effectivePermissions({ isOwner: false, rolePermissions: ["chat:use"], orgId: "org-1" }), ["chat:use"]);
  assert.equal(effectivePermissions({ isOwner: true, rolePermissions: [], orgId: null }).includes("chat:use"), true);
});

test("the chat adoption adds chat:use to any role that lacks it and keeps the catalog order", () => {
  assert.deepEqual(withChatPermission(["settings:read", "keys:read"]), ["keys:read", "settings:read", "chat:use"]);
  assert.deepEqual(withChatPermission(["playground:use", "mcp:read"]), ["playground:use", "chat:use", "mcp:read"]);
  assert.deepEqual(withChatPermission([]), ["chat:use"]);
  assert.deepEqual(withChatPermission(["unknown:perm"]), ["chat:use"]);
  assert.equal(withChatPermission(["keys:read", "chat:use"]), null);
});

test("operator cannot manage roles, settings, user security, or MCP catalog", () => {
  for (const permission of ["roles:manage", "settings:manage", "users:security", "mcp:manage"] as const) {
    assert.equal(roleTemplates.operator.includes(permission), false, permission);
  }
  assert.equal(roleTemplates.operator.includes("users:manage"), true);
  assert.equal(roleTemplates.operator.includes("keys:read-all"), true);
  assert.equal(roleTemplates.operator.includes("mcp:read"), true);
  assert.equal(roleTemplates.operator.includes("mcp:install"), true);
  assert.equal(roleTemplates.finance.includes("mcp:read"), true);
  assert.equal(roleTemplates.finance.includes("mcp:install"), false);
  assert.equal(roleTemplates.viewer.includes("mcp:read"), true);
  const companyPermissions = new Set<string>(COMPANY_PERMISSIONS);
  assert.equal(companyPermissions.has("mcp:read"), true);
  assert.equal(companyPermissions.has("mcp:install"), true);
  assert.equal(companyPermissions.has("mcp:manage"), false);
});

test("only admins read stored request content by default", () => {
  assert.equal(permissionCatalog["logs:content"].level, "sensitive");
  assert.equal(roleTemplates.admin.includes("logs:content"), true);
  for (const key of ["operator", "finance", "viewer"] as const) {
    assert.equal(roleTemplates[key].includes("logs:content"), false, key);
  }
});

test("finance sees all spend without managing keys or settings", () => {
  const finance = roleTemplates.finance;
  assert.equal(finance.includes("spend:read-all"), true);
  assert.equal(finance.includes("keys:manage"), false);
  assert.equal(finance.includes("settings:manage"), false);
  assert.equal(finance.includes("keys:read-all"), false);
  assert.equal(finance.includes("playground:use"), false);
});

test("viewer is read-only plus playground and its own MCP use", () => {
  const viewer = roleTemplates.viewer;
  for (const permission of viewer) {
    const meta = permissionCatalog[permission];
    assert.ok(meta.level === "view" || meta.domain === "tools" || permission === "mcp:connect", permission);
  }
  assert.equal(viewer.includes("roles:manage"), false);
});

test("unknown permissions are dropped and order follows the catalog", () => {
  assert.deepEqual(permissionList(["roles:manage", "nope", "assistant:use", "keys:read", 42]), ["keys:read", "roles:manage"]);
  assert.deepEqual(sortPermissions(["settings:read", "keys:read"]), ["keys:read", "settings:read"]);
  assert.deepEqual(permissionList("keys:read"), []);
});

test("the owner holds every permission regardless of role", () => {
  assert.deepEqual(effectivePermissions({ isOwner: true, rolePermissions: [], orgId: null }), permissions);
  assert.deepEqual(effectivePermissions({ isOwner: false, rolePermissions: null, orgId: null }), []);
});

test("nobody grants or manages beyond their own permissions", () => {
  const operator = grantActor(session(roleTemplates.operator));
  assert.equal(canGrant(operator, roleTemplates.viewer), true);
  assert.equal(canGrant(operator, roleTemplates.admin), false);
  assert.equal(canManage(operator, roleTemplates.finance), true);
  assert.equal(canManage(operator, roleTemplates.admin), false);
  const owner = grantActor(session([], true));
  assert.equal(canGrant(owner, roleTemplates.admin), true);
  assert.equal(isSubset(["keys:read"], ["keys:read", "keys:manage"]), true);
  assert.equal(isSubset(["roles:manage"], ["keys:read"]), false);
});

test("visibility follows permissions, not role names", () => {
  const viewer = session(roleTemplates.viewer);
  const finance = session(roleTemplates.finance);
  const operator = session(roleTemplates.operator);
  assert.equal(seesAllResources(viewer), false);
  assert.equal(seesAllResources(operator), true);
  assert.equal(seesAllSpend(finance), true);
  assert.equal(seesAllSpend(viewer), false);
  assert.equal(keyVisibleTo(viewer, { userId: "u1", orgId: null }), true);
  assert.equal(keyVisibleTo(viewer, { userId: "u2", orgId: null }), false);
  assert.equal(keyVisibleTo(operator, { userId: "u2", orgId: "org_a" }), true);
});

test("company users keep only company permissions of their role", () => {
  const scoped = effectivePermissions({ isOwner: false, rolePermissions: [...roleTemplates.admin], orgId: "org_a" });
  assert.deepEqual(scoped, permissionList([...COMPANY_PERMISSIONS]));
  for (const permission of ["providers:manage", "settings:read", "users:read", "roles:manage", "models:read"] as const) {
    assert.equal(scoped.includes(permission), false, permission);
  }
  assert.deepEqual(
    effectivePermissions({ isOwner: false, rolePermissions: ["keys:read", "providers:read"], orgId: "org_a" }),
    ["keys:read"],
  );
  assert.deepEqual(effectivePermissions({ isOwner: true, rolePermissions: [], orgId: "org_a" }), permissions);
});

test("company scope narrows keys and spend to the assigned company", () => {
  const platform = session(roleTemplates.admin);
  const company = session(roleTemplates.admin, false, "org_a");
  const companyViewer = session(roleTemplates.viewer, false, "org_a");
  const owner = session([], true, "org_a");
  assert.equal(companyOf(platform), null);
  assert.equal(companyOf(company), "org_a");
  assert.equal(companyOf(owner), null);
  assert.equal(companyOf({ ...owner, workspaceOrgId: "org_a" }), "org_a");
  assert.equal(companyOf({ ...company, workspaceOrgId: "org_x" }), "org_a");
  assert.equal(inCompany(platform, "org_b"), true);
  assert.equal(inCompany(company, "org_a"), true);
  assert.equal(inCompany(company, "org_b"), false);
  assert.equal(inCompany(company, null), false);
  assert.deepEqual(keyScope(platform), {});
  assert.deepEqual(keyScope(company), { orgId: "org_a" });
  assert.deepEqual(keyScope(companyViewer), { orgId: "org_a", userId: "u1" });
  assert.deepEqual(spendScope(company), { orgId: "org_a" });
  assert.deepEqual(spendScope(companyViewer), { orgId: "org_a", userId: "u1" });
  assert.equal(keyVisibleTo(company, { userId: "u9", orgId: "org_a" }), true);
  assert.equal(keyVisibleTo(company, { userId: "u1", orgId: "org_b" }), false);
  assert.equal(keyVisibleTo(company, { userId: "u1", orgId: null }), false);
});
