import { permissionList } from "@/lib/auth/permissions";
import type { Permission } from "@/types/auth";
import type { SystemMcpArea, SystemPermissionChoice } from "@/types/mcp";

export const SYSTEM_MCP_AREAS = ["usage", "catalog", "manage", "structure"] as const satisfies readonly SystemMcpArea[];

export const SYSTEM_MCP_CATALOG: readonly SystemPermissionChoice[] = [
  { permission: "spend:read", area: "usage", write: false },
  { permission: "spend:read-all", area: "usage", write: false },
  { permission: "models:read", area: "catalog", write: false },
  { permission: "providers:read", area: "catalog", write: false },
  { permission: "pricing:read", area: "catalog", write: false },
  { permission: "keys:read", area: "manage", write: false },
  { permission: "keys:read-all", area: "manage", write: false },
  { permission: "mcp:read", area: "manage", write: false },
  { permission: "keys:manage", area: "manage", write: true },
  { permission: "budgets:manage", area: "manage", write: true },
  { permission: "models:manage", area: "manage", write: true },
  { permission: "providers:manage", area: "manage", write: true },
  { permission: "pricing:manage", area: "manage", write: true },
  { permission: "mcp:install", area: "manage", write: true },
  { permission: "mcp:manage", area: "manage", write: true },
  { permission: "tenancy:read", area: "structure", write: false },
  { permission: "users:read", area: "structure", write: false },
  { permission: "tenancy:manage", area: "structure", write: true },
  { permission: "users:manage", area: "structure", write: true },
];

export const SYSTEM_MCP_PERMISSIONS: readonly Permission[] = SYSTEM_MCP_CATALOG.map((choice) => choice.permission);

const ALLOWED = new Set<Permission>(SYSTEM_MCP_PERMISSIONS);

export function systemPermissionList(value: unknown): Permission[] {
  return permissionList(value).filter((permission) => ALLOWED.has(permission));
}

export function intersectSystemPermissions(granted: unknown, current: readonly Permission[]): Permission[] {
  const held = new Set(current);
  return systemPermissionList(granted).filter((permission) => held.has(permission));
}

export function choicesWithin(held: readonly Permission[]): SystemPermissionChoice[] {
  const allowed = new Set(held);
  return SYSTEM_MCP_CATALOG.filter((choice) => allowed.has(choice.permission));
}
