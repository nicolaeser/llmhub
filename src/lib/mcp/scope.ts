import "server-only";
import { AuthError } from "@/lib/auth/errors";
import { requireActor } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { assertPlatform, companyOf } from "@/lib/auth/scope";
import db from "@/lib/db/prisma";
import type { ModelAccessor, ModelCallbackTools } from "@prisma/orm-postgres/orm-client";
import type { Contract } from "@/generated/prisma/contract";
import type { AuthenticatedSession } from "@/types/auth";

type ServerFields = ModelAccessor<Contract, "McpServer", "public">;
type ServerTools = ModelCallbackTools<Contract, "McpServer", "public">;

export function seesMcp(session: Pick<AuthenticatedSession, "permissions">): boolean {
  return hasPerm(session.permissions, PERMISSIONS.MCP_READ);
}

export function canConnectPersonalMcp(session: Pick<AuthenticatedSession, "permissions">): boolean {
  return hasPerm(session.permissions, PERMISSIONS.MCP_CONNECT);
}

export function opensMcp(session: Pick<AuthenticatedSession, "permissions">): boolean {
  return seesMcp(session) || canConnectPersonalMcp(session);
}

export function managesMcp(session: Pick<AuthenticatedSession, "permissions">): boolean {
  return hasPerm(session.permissions, PERMISSIONS.MCP_MANAGE);
}

export function installableServer(server: ServerFields, { fns }: ServerTools) {
  return fns.or(
    server.credentialMode.eq("company"),
    fns.and(server.credentialMode.eq("person"), server.credentialFallback.eq("company")),
  );
}

export function visibleToCompany(company: string) {
  return (server: ServerFields, tools: ServerTools) =>
    tools.fns.or(
      installableServer(server, tools),
      server.global.eq(true),
      server.installations.some({ orgId: company }),
      server.assignments.some((assignment, inner) =>
        inner.fns.or(
          assignment.orgId.eq(company),
          assignment.team.some({ orgId: company }),
          assignment.project.some({ orgId: company }),
          assignment.member.some({ orgId: company }),
          assignment.user.some({ orgId: company }),
          assignment.key.some({ orgId: company }),
        ),
      ),
    );
}


export function managesMcpRules(session: Pick<AuthenticatedSession, "permissions">, company: string | null): boolean {
  return managesMcp(session) || Boolean(company && hasPerm(session.permissions, PERMISSIONS.MCP_INSTALL));
}

export function editsMcpRules(session: Pick<AuthenticatedSession, "permissions">): boolean {
  return managesMcp(session) || hasPerm(session.permissions, PERMISSIONS.MCP_INSTALL);
}

export async function mcpRuleCompany(session: AuthenticatedSession, requestedOrgId: string | null | undefined): Promise<string | null> {
  const company = companyOf(session);
  if (company) {
    if (!managesMcpRules(session, company) || (requestedOrgId && requestedOrgId !== company)) throw new AuthError("FORBIDDEN");
    return company;
  }
  if (!requestedOrgId) {
    if (!managesMcp(session)) throw new AuthError("FORBIDDEN");
    return null;
  }
  if (!managesMcp(session) && !hasPerm(session.permissions, PERMISSIONS.MCP_INSTALL)) throw new AuthError("FORBIDDEN");
  const org = await db.orm.public.Organization.where({ id: requestedOrgId }).select("id").first();
  if (!org) throw new Error("ORG_NOT_FOUND");
  return org.id;
}

export function mcpAccess(session: Pick<AuthenticatedSession, "permissions">, company: string | null) {
  const canManage = !company && managesMcp(session);
  return {
    canManage,
    canInstall: canManage || hasPerm(session.permissions, PERMISSIONS.MCP_INSTALL),
    canAssign: managesMcpRules(session, company),
  };
}

export async function requireMcpManager(): Promise<AuthenticatedSession> {
  const session = await requireActor();
  if (!managesMcp(session)) throw new AuthError("FORBIDDEN");
  assertPlatform(session);
  return session;
}
