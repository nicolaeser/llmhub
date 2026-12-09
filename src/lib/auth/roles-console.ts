import "server-only";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { grantActor } from "@/lib/auth/grants";
import { PERMISSIONS } from "@/lib/auth/permissions";
import {
  changeRole,
  createRole,
  deleteRole,
  resetRoleToTemplate,
  restoreRoleTemplate,
  updateRole,
} from "@/lib/auth/roles";

export function createConsoleRole(input: unknown) {
  return changeRole((session) => createRole(grantActor(session), session.user.id, input));
}

export function updateConsoleRole(roleId: string, input: unknown) {
  return changeRole((session) => updateRole(grantActor(session), session.user.id, roleId, input));
}

export async function deleteConsoleRole(roleId: string) {
  const session = await requirePlatformPermission(PERMISSIONS.ROLES_MANAGE);
  await deleteRole(grantActor(session), session.user.id, roleId);
  return { id: roleId };
}

export function resetConsoleRole(roleId: string, revision: unknown) {
  return changeRole((session) => resetRoleToTemplate(grantActor(session), session.user.id, roleId, revision));
}

export function restoreConsoleRoleTemplate(key: string) {
  return changeRole((session) => restoreRoleTemplate(grantActor(session), session.user.id, key));
}
