import "server-only";
import db from "@/lib/db/prisma";
import { AuthError } from "@/lib/auth/errors";
import { COMPANY_PERMISSIONS, effectivePermissions } from "@/lib/auth/permissions";
import { companyOf } from "@/lib/auth/scope";
import { requestMeta } from "@/lib/auth/session";
import { choicesWithin, intersectSystemPermissions, systemPermissionList } from "@/lib/mcp/system/permissions";
import { SYSTEM_TOOLS, systemToolsFor } from "@/lib/mcp/system/registry";
import { toolAllowed } from "@/lib/mcp/system/tool-kit";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import type { Principal } from "@/types/gateway";
import type { McpTokenTarget, SystemPermissionChoice } from "@/types/mcp";

export type SystemActor = {
  session: AuthenticatedSession;
  keyId: string;
  keyKind: "mcp" | "oauth";
  companyId: string | null;
};

const COMPANY_SET = new Set<Permission>(COMPANY_PERMISSIONS);

function interactive(session: AuthenticatedSession): boolean {
  return (
    session.secondFactor !== "MANAGEMENT_KEY" &&
    session.secondFactor !== "MCP_TOKEN" &&
    session.secondFactor !== "EMBED_WIDGET"
  );
}

export function companyCapped(permissions: readonly Permission[], companyId: string | null): Permission[] {
  return companyId ? permissions.filter((permission) => COMPANY_SET.has(permission)) : [...permissions];
}

function unlocksTool(session: AuthenticatedSession, permission: Permission): boolean {
  const without = { ...session, permissions: session.permissions.filter((held) => held !== permission) };
  return SYSTEM_TOOLS.some((tool) => toolAllowed(tool, session) && (tool.permissions.includes(permission) || !toolAllowed(tool, without)));
}

export function systemPermissionChoices(session: AuthenticatedSession): SystemPermissionChoice[] {
  if (!interactive(session)) return [];
  const held = companyCapped(session.permissions, companyOf(session));
  const capped = { ...session, permissions: held };
  return choicesWithin(held).filter((choice) => unlocksTool(capped, choice.permission));
}

export function checkSystemPermissions(session: AuthenticatedSession, requested: unknown, target: McpTokenTarget): Permission[] {
  if (requested === undefined || requested === null) return [];
  if (!Array.isArray(requested) || requested.some((item) => typeof item !== "string")) throw new Error("VALIDATION");
  const wanted = systemPermissionList(requested);
  if (wanted.length !== new Set(requested).size) throw new Error("VALIDATION");
  if (!wanted.length) return [];
  if (target.kind !== "self") throw new Error("VALIDATION");
  const offered = new Set(systemPermissionChoices(session).map((choice) => choice.permission));
  if (wanted.some((permission) => !offered.has(permission))) throw new AuthError("FORBIDDEN");
  return wanted;
}

function keyKindOf(kind: string): "mcp" | "oauth" | null {
  return kind === "mcp" || kind === "oauth" ? kind : null;
}

export async function systemActor(principal: Principal): Promise<SystemActor | null> {
  const keyId = principal.key?.token_id;
  if (!keyId || principal.connect) return null;
  const row = await db.orm.public.VirtualKey.where({ id: keyId })
    .select("kind", "userId", "orgId", "memberId", "projectId", "systemPermissions")
    .include("user", (owner) => owner.include("role", (role) => role.select("id", "templateKey", "name", "permissions")))
    .first();
  const keyKind = row ? keyKindOf(row.kind) : null;
  if (!row || !keyKind || !row.user || row.memberId || row.projectId) return null;
  const { role, ...user } = row.user;
  if (user.blocked || user.credentialsSuspendedAt) return null;
  if (user.orgId && row.orgId !== user.orgId) return null;
  const companyId = user.orgId ?? row.orgId ?? null;
  const current = companyCapped(
    effectivePermissions({ isOwner: user.isOwner, rolePermissions: role?.permissions ?? [], orgId: user.orgId }),
    companyId,
  );
  const permissions = intersectSystemPermissions(row.systemPermissions, current);
  if (!permissions.length) return null;
  const meta = await requestMeta().catch(() => ({ ipAddress: null, userAgent: null }));
  return {
    keyId,
    keyKind,
    companyId,
    session: {
      error: false,
      sessionId: "",
      user: { ...user, orgId: companyId },
      isOwner: false,
      role: role ? { id: role.id, templateKey: role.templateKey, name: role.name } : null,
      permissions,
      secondFactor: "MCP_TOKEN",
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    },
  };
}

export async function systemMcpAvailable(principal: Principal): Promise<boolean> {
  return (await systemActor(principal)) !== null;
}

export async function systemMcpToolCount(principal: Principal): Promise<number> {
  const actor = await systemActor(principal);
  return actor ? systemToolsFor(actor.session).length : 0;
}
