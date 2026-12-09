import type { McpInstanceCount } from "@/types/mcp";

export function instanceCount(
  rows: readonly { orgId: string | null; enabled: boolean; lastError: string }[],
  companyId: string | null,
  canRead: boolean,
): McpInstanceCount {
  const visible = rows.filter((row) => !row.orgId || (canRead && (!companyId || row.orgId === companyId)));
  const enabled = visible.filter((row) => row.enabled);
  return { total: visible.length, enabled: enabled.length, failing: enabled.filter((row) => Boolean(row.lastError)).length };
}
