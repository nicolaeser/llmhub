import "server-only";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { requireActor } from "@/lib/auth/guards";
import { companyOf } from "@/lib/auth/scope";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import type { McpCapabilities, McpCapabilityKey, McpCapabilityReason } from "@/types/mcp";

export function mcpCapabilities(session: AuthenticatedSession): McpCapabilities {
  const company = companyOf(session);
  const held = (permission: Permission) => hasPerm(session.permissions, permission);
  const reasons: Partial<Record<McpCapabilityKey, McpCapabilityReason>> = {};
  const view = held(PERMISSIONS.MCP_READ);
  if (!view) reasons.view = "needsMcpRead";
  const useSelf = held(PERMISSIONS.MCP_CONNECT);
  if (!useSelf) reasons.useSelf = "needsMcpConnect";
  const managePlatform = !company && held(PERMISSIONS.MCP_MANAGE);
  if (!managePlatform) reasons.managePlatform = held(PERMISSIONS.MCP_MANAGE) ? "leaveCompanyWorkspace" : "needsMcpManage";
  const installs = held(PERMISSIONS.MCP_INSTALL) || managePlatform;
  const setupCompany = installs ? (company ? { all: false, orgIds: [company] } : { all: true, orgIds: [] }) : { all: false, orgIds: [] };
  if (!installs) reasons.setupCompany = "needsMcpInstall";
  const issueForOthers = held(PERMISSIONS.KEYS_MANAGE) && held(PERMISSIONS.TENANCY_MANAGE);
  if (!issueForOthers) reasons.issueForOthers = "needsKeysAndTenancyManage";
  return { view, useSelf, setupCompany, managePlatform, issueForOthers, reasons };
}

export function setsUpCompany(capabilities: Pick<McpCapabilities, "setupCompany">, orgId: string): boolean {
  return Boolean(orgId) && (capabilities.setupCompany.all || capabilities.setupCompany.orgIds.includes(orgId));
}

export async function loadMcpCapabilities(): Promise<McpCapabilities> {
  return mcpCapabilities(await requireActor());
}
