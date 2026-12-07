import "server-only";
import { AuthError } from "@/lib/auth/errors";
import { requireActor } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { assertPlatform } from "@/lib/auth/scope";
import type { ModelAccessor, ModelCallbackTools } from "@prisma/orm-postgres/orm-client";
import type { Contract } from "@/generated/prisma/contract";
import type { AuthenticatedSession } from "@/types/auth";

type ServerFields = ModelAccessor<Contract, "McpServer", "public">;
type ServerTools = ModelCallbackTools<Contract, "McpServer", "public">;

export function seesMcp(session: Pick<AuthenticatedSession, "permissions">): boolean {
  return hasPerm(session.permissions, PERMISSIONS.SETTINGS_READ) || hasPerm(session.permissions, PERMISSIONS.MCP_READ);
}

export function canConnectPersonalMcp(session: Pick<AuthenticatedSession, "permissions">): boolean {
  return seesMcp(session) || hasPerm(session.permissions, PERMISSIONS.MCP_CONNECT);
}

export function managesMcp(session: Pick<AuthenticatedSession, "permissions">): boolean {
  return hasPerm(session.permissions, PERMISSIONS.SETTINGS_MANAGE) || hasPerm(session.permissions, PERMISSIONS.MCP_MANAGE);
}

export function visibleToCompany(company: string) {
  return (server: ServerFields, { fns }: ServerTools) =>
    fns.or(
      server.template.eq(true),
      server.credentialMode.eq("company"),
      server.global.eq(true),
      server.installations.some({ orgId: company }),
      server.assignments.some((assignment, tools) =>
        tools.fns.or(
          assignment.orgId.eq(company),
          assignment.team.some({ orgId: company }),
          assignment.project.some({ orgId: company }),
          assignment.member.some({ orgId: company }),
          assignment.key.some({ orgId: company }),
        ),
      ),
    );
}


export function managesMcpRules(session: Pick<AuthenticatedSession, "permissions">, company: string | null): boolean {
  return managesMcp(session) || Boolean(company && hasPerm(session.permissions, PERMISSIONS.MCP_INSTALL));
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
