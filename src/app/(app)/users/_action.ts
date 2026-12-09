"use server";

import { grantedPermissions } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadRolesConsole } from "@/lib/auth/roles";
import {
  createConsoleRole,
  deleteConsoleRole,
  resetConsoleRole,
  restoreConsoleRoleTemplate,
  updateConsoleRole,
} from "@/lib/auth/roles-console";
import { runAction } from "@/lib/http/action-result";
import { addBoost, loadBudget, removeBoost, setBudget } from "@/lib/tenancy/budgets";
import { loadUsersConsole } from "@/lib/auth/users";
import {
  assignConsoleUserAccess,
  createConsoleUser,
  deleteConsoleUser,
  resetConsoleUserTwoFactor,
  restoreConsoleUserCredentials,
  revokeConsoleUserSessions,
  setConsoleEmergencyAccess,
  setConsoleUserBlocked,
  setConsoleUserContentLogging,
  setConsoleUserPassword,
} from "@/lib/auth/users-console";
import type { BoostInput, BudgetInput, BudgetRef } from "@/types/structure";

export async function loadUserTabsAction() {
  return runAction(() => grantedPermissions([PERMISSIONS.USERS_READ, PERMISSIONS.ROLES_MANAGE]));
}

export async function loadConsoleUsersAction() {
  return runAction(() => loadUsersConsole());
}

export async function createUserAction(input: unknown) {
  return runAction(() =>
    createConsoleUser(input),
  );
}

export async function setUserBlockedAction(id: string, blocked: boolean) {
  return runAction(() =>
    setConsoleUserBlocked(id, blocked),
  );
}

export async function restoreUserCredentialsAction(id: string) {
  return runAction(() =>
    restoreConsoleUserCredentials(id),
  );
}

export async function setEmergencyAccessAction(input: unknown) {
  return runAction(() =>
    setConsoleEmergencyAccess(input),
  );
}

export async function setUserContentLoggingAction(id: string, enabled: boolean) {
  return runAction(() =>
    setConsoleUserContentLogging(id, enabled),
  );
}

export async function deleteUserAction(id: string) {
  return runAction(() => deleteConsoleUser(id));
}

export async function setUserPasswordAction(input: unknown) {
  return runAction(() =>
    setConsoleUserPassword(input),
  );
}

export async function assignUserAccessAction(input: unknown) {
  return runAction(() =>
    assignConsoleUserAccess(input),
  );
}

export async function resetUserTwoFactorAction(input: unknown) {
  return runAction(() =>
    resetConsoleUserTwoFactor(input),
  );
}

export async function revokeUserSessionsAction(id: string) {
  return runAction(() =>
    revokeConsoleUserSessions(id),
  );
}

export async function loadBudgetAction(input: BudgetRef) {
  return runAction(() => loadBudget({ ...input, kind: "user" }));
}

export async function setBudgetAction(input: BudgetInput) {
  return runAction(() => setBudget({ ...input, kind: "user" }));
}

export async function addBoostAction(input: BoostInput) {
  return runAction(() => addBoost({ ...input, kind: "user" }));
}

export async function removeBoostAction(boostId: string) {
  return runAction(() => removeBoost(boostId, "user"));
}

export async function loadRolesAction() {
  return runAction(() => loadRolesConsole());
}

export async function createRoleAction(input: unknown) {
  return runAction(() => createConsoleRole(input));
}

export async function updateRoleAction(roleId: string, input: unknown) {
  return runAction(() =>
    updateConsoleRole(roleId, input),
  );
}

export async function deleteRoleAction(roleId: string) {
  return runAction(() => deleteConsoleRole(roleId));
}

export async function resetRoleAction(roleId: string, revision: number) {
  return runAction(() =>
    resetConsoleRole(roleId, revision),
  );
}

export async function restoreTemplateAction(key: string) {
  return runAction(() =>
    restoreConsoleRoleTemplate(key),
  );
}
