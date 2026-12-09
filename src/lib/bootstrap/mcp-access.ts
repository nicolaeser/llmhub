import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";
import { arrays, atomic } from "@/lib/db/sql";
import { textList } from "@/lib/utils/lists";
import { permissionList, sortPermissions } from "@/lib/auth/permissions";
import type { Permission } from "@/types/auth";

export const MCP_ACCESS_REWORK_ADOPTED = "mcp_access_rework_adopted";

const SUCCESSORS: readonly (readonly [Permission, Permission])[] = [
  ["settings:read", "mcp:read"],
  ["settings:manage", "mcp:manage"],
  ["settings:read", "mcp:connect"],
  ["mcp:read", "mcp:connect"],
  ["keys:manage", "mcp:connect"],
];

const SOURCES: readonly Permission[] = [...new Set(SUCCESSORS.map(([from]) => from))];

export function withMcpPermissions(stored: readonly string[]): Permission[] | null {
  const held = permissionList(stored);
  const added = [...new Set(SUCCESSORS.filter(([from, to]) => held.includes(from) && !held.includes(to)).map(([, to]) => to))];
  return added.length ? sortPermissions([...held, ...added]) : null;
}

async function upgradeRoles(q: Queryable): Promise<number> {
  const roles = await q.orm.public.Role.where((role, { fns }) => arrays.hasSome(fns, role.permissions, SOURCES))
    .select("id", "permissions", "revision")
    .all();
  let upgraded = 0;
  for (const role of roles) {
    const next = withMcpPermissions(textList(role.permissions));
    if (!next) continue;
    upgraded += await atomic.increment(q, "Role", { id: role.id, revision: role.revision }, { revision: 1 }, { permissions: next });
  }
  return upgraded;
}

async function upgradeManagementKeys(q: Queryable): Promise<number> {
  const keys = await q.orm.public.ManagementKey.where((key, { fns }) => arrays.hasSome(fns, key.permissions, SOURCES))
    .select("id", "permissions")
    .all();
  let upgraded = 0;
  for (const key of keys) {
    const next = withMcpPermissions(textList(key.permissions));
    if (!next) continue;
    upgraded += await q.orm.public.ManagementKey.where({ id: key.id }).updateAndCount({ permissions: next });
  }
  return upgraded;
}

async function adoptCredentialModes(q: Queryable): Promise<number> {
  const promoted = await q.orm.public.McpServer.where({ template: true })
    .where((server) => server.credentialMode.in(["", "shared"]))
    .where((server) => server.kind.notIn(["media", "knowledge"]))
    .updateAndCount({ credentialMode: "company", credentialFallback: "none" });
  const mirrored = await q.orm.public.McpServer.where({ template: false, credentialMode: "company" }).updateAndCount({ template: true });
  return promoted + mirrored;
}

export async function adoptMcpAccessRework(q: Queryable = db): Promise<{ roles: number; managementKeys: number; servers: number }> {
  if (await q.orm.public.Setting.where({ key: MCP_ACCESS_REWORK_ADOPTED }).first()) return { roles: 0, managementKeys: 0, servers: 0 };
  const roles = await upgradeRoles(q);
  const managementKeys = await upgradeManagementKeys(q);
  const servers = await adoptCredentialModes(q);
  await q.orm.public.Setting.createAndCount([{ key: MCP_ACCESS_REWORK_ADOPTED, value: "1" }], { onConflict: "skip" });
  return { roles, managementKeys, servers };
}
