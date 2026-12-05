import "server-only";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import {
  assignUserAccess,
  changeUsers,
  createUser,
  deleteUser,
  resetUserTwoFactor,
  restoreUserCredentials,
  revokeUserSessions,
  setEmergencyAccess,
  setUserBlocked,
  setUserContentLogging,
  setUserPassword,
} from "@/lib/auth/users";

export function createConsoleUser(input: unknown) {
  return changeUsers(PERMISSIONS.USERS_MANAGE, (session) => createUser(session, input));
}

export function setConsoleUserBlocked(id: string, blocked: boolean) {
  return changeUsers(PERMISSIONS.USERS_MANAGE, (session) => setUserBlocked(session, id, blocked));
}

export function restoreConsoleUserCredentials(id: string) {
  return changeUsers(PERMISSIONS.USERS_MANAGE, (session) => restoreUserCredentials(session, id));
}

export function setConsoleEmergencyAccess(input: unknown) {
  return changeUsers(PERMISSIONS.USERS_SECURITY, (session) => setEmergencyAccess(session, input));
}

export function setConsoleUserContentLogging(id: string, enabled: boolean) {
  return changeUsers(PERMISSIONS.USERS_MANAGE, (session) => setUserContentLogging(session, id, enabled === true));
}

export async function deleteConsoleUser(id: string) {
  await deleteUser(await requirePlatformPermission(PERMISSIONS.USERS_MANAGE), id);
  return { id };
}

export function setConsoleUserPassword(input: unknown) {
  return changeUsers(PERMISSIONS.USERS_MANAGE, (session) => setUserPassword(session, input));
}

export function assignConsoleUserAccess(input: unknown) {
  return changeUsers(PERMISSIONS.USERS_MANAGE, (session) => assignUserAccess(session, input));
}

export function resetConsoleUserTwoFactor(input: unknown) {
  return changeUsers(PERMISSIONS.USERS_SECURITY, (session) => resetUserTwoFactor(session, input));
}

export function revokeConsoleUserSessions(id: string) {
  return changeUsers(PERMISSIONS.USERS_SECURITY, (session) => revokeUserSessions(session, id));
}
