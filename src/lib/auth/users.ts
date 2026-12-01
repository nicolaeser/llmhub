import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";
import { isUniqueViolation } from "@/lib/db/errors";
import { atomic, type Assignments } from "@/lib/db/sql";
import { SESSION_IDLE_TTL_MS } from "@/lib/auth/cookie";
import { restoreCredentials } from "@/lib/auth/credentials";
import { appRoleManagedUserIds, roleProvider } from "@/lib/auth/directory-roles";
import { AuthError, parseAuthInput } from "@/lib/auth/errors";
import { assertCanGrant, assertCanManage, canManage, grantActor } from "@/lib/auth/grants";
import {
  EMERGENCY_ACCESS_LIMIT,
  hasEmergencyAccess,
  localSignInPolicy,
  providerLinkedUserIds,
} from "@/lib/auth/local-sign-in";
import {
  effectivePermissions,
  hasPerm,
  isRoleTemplateKey,
  permissionList,
  PERMISSIONS,
} from "@/lib/auth/permissions";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { seesAllSpend } from "@/lib/auth/scope";
import { assertPasswordPolicy, hashPassword } from "@/lib/auth/password";
import { roleOptions } from "@/lib/auth/roles";
import { requestMeta } from "@/lib/auth/session";
import { requireStepUp } from "@/lib/auth/second-factor";
import { securityEvent, userActor } from "@/lib/auth/security-events";
import { clearSecondFactorFailures } from "@/lib/auth/throttle";
import { removeUserWithInternalKeys } from "@/lib/auth/user-removal";
import { writeAudit } from "@/lib/audit";
import { getEnterprise, normalizeOidc } from "@/lib/settings/enterprise";
import { money } from "@/lib/utils/money";
import {
  emergencyAccessSchema,
  idSchema,
  userCreateSchema,
  userAccessSchema,
  userPasswordSchema,
  userSecurityResetSchema,
} from "@/schemas/auth";
import type { AuthenticatedSession, GrantActor, Permission, TargetRow } from "@/types/auth";
import type { ConsoleUser, InsightReach, UsersConsolePayload } from "@/types/users";

function targetPermissions(target: TargetRow) {
  return effectivePermissions({
    isOwner: target.isOwner,
    rolePermissions: target.role?.permissions ?? [],
    orgId: target.orgId,
  });
}

async function loadTarget(userId: unknown) {
  const id = parseAuthInput(idSchema, userId);
  const target = await db.orm.public.User.where({ id })
    .include("role", (role) => role.select("permissions"))
    .first();
  if (!target) throw new AuthError("USER_NOT_FOUND");
  return target;
}

async function reviseUser(q: Queryable, id: string, set: Assignments<"User">): Promise<void> {
  if (!(await atomic.increment(q, "User", { id }, { revision: 1 }, set))) throw new AuthError("USER_NOT_FOUND");
}

function assertManageable(
  session: AuthenticatedSession,
  target: TargetRow,
  options: { allowSelf?: boolean } = {},
) {
  if (!options.allowSelf && target.id === session.user.id) throw new AuthError("CANNOT_SELF");
  if (target.isOwner) throw new AuthError("OWNER_PROTECTED");
  assertCanManage(grantActor(session), targetPermissions(target), "USER_PROTECTED");
}

async function resolveCompany(orgId?: string): Promise<string | null> {
  const id = orgId?.trim() || null;
  if (id && !(await db.orm.public.Organization.where({ id }).select("id").first())) {
    throw new AuthError("VALIDATION");
  }
  return id;
}

async function assignableRole(actor: GrantActor, roleId: string) {
  const role = await db.orm.public.Role.where({ id: roleId }).first();
  if (!role) throw new AuthError("ROLE_NOT_FOUND");
  assertCanGrant(actor, permissionList(role.permissions));
  return role;
}

function insightReach(session: AuthenticatedSession): InsightReach {
  if (!hasPerm(session.permissions, PERMISSIONS.SPEND_READ)) return "none";
  return seesAllSpend(session) ? "all" : "own";
}

export function usersConsoleAccess(session: AuthenticatedSession) {
  const manages = hasPerm(session.permissions, PERMISSIONS.USERS_MANAGE);
  const secures = hasPerm(session.permissions, PERMISSIONS.USERS_SECURITY);
  const budgets = hasPerm(session.permissions, PERMISSIONS.BUDGETS_MANAGE);
  return {
    canManage: manages,
    canSecure: secures,
    canBudget: budgets,
    canAct: manages || secures || budgets,
    seesSpend: budgets || seesAllSpend(session),
    canSeeCompanies: hasPerm(session.permissions, PERMISSIONS.TENANCY_READ),
    insights: insightReach(session),
  };
}

async function roleManagement(userIds?: readonly string[]) {
  const oidc = normalizeOidc((await getEnterprise()).oidc);
  const policy = localSignInPolicy(oidc);
  const [managed, linked] = await Promise.all([
    appRoleManagedUserIds(oidc, userIds),
    providerLinkedUserIds(policy, userIds),
  ]);
  return { provider: roleProvider(oidc), managed, policy, linked };
}

export async function usersConsole(session: AuthenticatedSession): Promise<UsersConsolePayload> {
  const actor = grantActor(session);
  const access = usersConsoleAccess(session);
  const now = new Date();
  const [users, roles, orgs, management] = await Promise.all([
    db.orm.public.User.orderBy((user) => user.email.asc())
      .include("role", (role) => role.select("id", "name", "templateKey", "permissions"))
      .include("org", (org) => org.select("alias"))
      .include("totp", (totp) => totp.select("enabledAt"))
      .include("passkeys", (passkeys) => passkeys.count())
      .include("sessions", (sessions) =>
        sessions
          .where((row, { fns }) =>
            fns.and(row.expiresAt.gt(now), row.lastActive.gt(new Date(now.getTime() - SESSION_IDLE_TTL_MS))),
          )
          .select("lastActive")
          .orderBy((row) => row.lastActive.desc()),
      )
      .all(),
    access.canManage ? roleOptions(actor) : [],
    access.canManage
      ? db.orm.public.Organization.orderBy((org) => org.alias.asc()).select("id", "alias").all()
      : [],
    roleManagement(),
  ]);
  return {
    users: users.map(
      (user): ConsoleUser => ({
        id: user.id,
        username: user.username,
        email: user.email,
        roleId: user.roleId,
        roleName: user.role?.name ?? null,
        roleTemplateKey: isRoleTemplateKey(user.role?.templateKey) ? user.role.templateKey : null,
        managedBy: !user.isOwner && management.managed.has(user.id) ? management.provider : null,
        isOwner: user.isOwner,
        blocked: user.blocked,
        credentialsSuspended: Boolean(user.credentialsSuspendedAt),
        emergencyAccess:
          user.emergencyAccess || hasEmergencyAccess(user, management.linked.has(user.id), management.policy),
        emergencyMarked: user.emergencyAccess,
        orgId: user.orgId,
        orgAlias: user.org?.alias ?? "",
        budget: access.seesSpend
          ? { maxBudget: money(user.maxBudget), spend: money(user.spend), budgetDuration: user.budgetDuration }
          : null,
        twoFactorEnabled: Boolean(user.totp?.enabledAt),
        passkeys: user.passkeys,
        activeSessions: user.sessions.length,
        lastActive: user.sessions[0]?.lastActive.toISOString() ?? null,
        mustChangePassword: user.mustChangePassword,
        logContent: user.logContent,
        revision: user.revision,
        manageable:
          access.canAct &&
          user.id !== session.user.id &&
          !user.isOwner &&
          canManage(actor, targetPermissions(user)),
      }),
    ),
    roles,
    orgs,
    selfId: session.user.id,
    canManage: access.canManage,
    canBudget: access.canBudget,
    canSecure: access.canSecure,
    canSeeCompanies: access.canSeeCompanies,
    insights: access.insights,
  };
}

export async function createUser(session: AuthenticatedSession, raw: unknown) {
  const input = parseAuthInput(userCreateSchema, raw);
  const role = await assignableRole(grantActor(session), input.roleId);
  const orgId = await resolveCompany(input.orgId);
  const exists = await db.orm.public.User.where((user, { fns }) =>
    fns.or(user.email.eq(input.email), user.username.eq(input.username)),
  )
    .select("id")
    .first();
  if (exists) throw new AuthError("USER_EXISTS");
  try {
    const user = await db.orm.public.User.select("id").create({
      username: input.username,
      email: input.email,
      password: await hashPassword(input.password),
      mustChangePassword: true,
      roleId: role.id,
      orgId,
    });
    await writeAudit({
      actor: session.user.id,
      action: "user.create",
      objectType: "user",
      objectId: user.id,
      after: { username: input.username, email: input.email, roleId: role.id, orgId },
    });
    return user;
  } catch (error) {
    if (isUniqueViolation(error)) throw new AuthError("USER_EXISTS");
    throw error;
  }
}

export async function setUserBlocked(
  session: AuthenticatedSession,
  userId: unknown,
  blocked: boolean,
) {
  const target = await loadTarget(userId);
  assertManageable(session, target);
  const meta = await requestMeta();
  await db.transaction(async (tx) => {
    await reviseUser(tx, target.id, { blocked });
    if (blocked) {
      await tx.orm.public.Session.where({ userId: target.id }).deleteAndCount();
      await tx.orm.public.LoginChallenge.where({ userId: target.id }).deleteAndCount();
    }
    await tx.orm.public.UserSecurityEvent.create({
      userId: target.id,
      ...securityEvent(userActor(session.user.id), blocked ? "account.blocked" : "account.unblocked", meta.ipAddress),
    });
  });
  await writeAudit({
    actor: session.user.id,
    action: "user.block",
    objectType: "user",
    objectId: target.id,
    after: { blocked },
  });
}

export async function restoreUserCredentials(session: AuthenticatedSession, userId: unknown) {
  const target = await loadTarget(userId);
  assertManageable(session, target);
  await restoreCredentials(target.id, session.user.id, (await requestMeta()).ipAddress);
}

export async function setEmergencyAccess(session: AuthenticatedSession, raw: unknown) {
  const input = parseAuthInput(emergencyAccessSchema, raw);
  const target = await loadTarget(input.userId);
  assertManageable(session, target);
  await requireStepUp(session.user.id, input.code);
  if (target.emergencyAccess === input.enabled) return;
  if (input.enabled) {
    const { marked } = await db.orm.public.User.where({ emergencyAccess: true }).aggregate((aggregate) => ({
      marked: aggregate.count(),
    }));
    if (marked >= EMERGENCY_ACCESS_LIMIT) throw new AuthError("EMERGENCY_ACCESS_LIMIT");
  }
  const meta = await requestMeta();
  await db.transaction(async (tx) => {
    await reviseUser(tx, target.id, { emergencyAccess: input.enabled });
    await tx.orm.public.UserSecurityEvent.create({
      userId: target.id,
      ...securityEvent(
        userActor(session.user.id),
        input.enabled ? "emergency_access.granted" : "emergency_access.removed",
        meta.ipAddress,
      ),
    });
  });
  await writeAudit({
    actor: session.user.id,
    action: "user.emergency_access",
    objectType: "user",
    objectId: target.id,
    before: { emergencyAccess: target.emergencyAccess },
    after: { emergencyAccess: input.enabled },
  });
}

export async function setUserContentLogging(
  session: AuthenticatedSession,
  userId: unknown,
  enabled: boolean,
) {
  const target = await loadTarget(userId);
  assertManageable(session, target);
  await reviseUser(db, target.id, { logContent: enabled });
  await writeAudit({
    actor: session.user.id,
    action: "user.content_logging",
    objectType: "user",
    objectId: target.id,
    after: { logContent: enabled },
  });
}

export async function deleteUser(session: AuthenticatedSession, userId: unknown) {
  const target = await loadTarget(userId);
  assertManageable(session, target);
  const { revokedKeys } = await removeUserWithInternalKeys(target.id);
  await writeAudit({
    actor: session.user.id,
    action: "user.delete",
    objectType: "user",
    objectId: target.id,
    before: {
      username: target.username,
      email: target.email,
      roleId: target.roleId,
      blocked: target.blocked,
      orgId: target.orgId,
    },
    after: { revokedKeys },
  });
}

export async function setUserPassword(session: AuthenticatedSession, raw: unknown) {
  const input = parseAuthInput(userPasswordSchema, raw);
  const target = await loadTarget(input.userId);
  assertManageable(session, target);
  assertPasswordPolicy(input.password, [target.email, target.username]);
  await requireStepUp(session.user.id, input.code);
  const meta = await requestMeta();
  const password = await hashPassword(input.password);
  await db.transaction(async (tx) => {
    await reviseUser(tx, target.id, { password, mustChangePassword: input.requireChange, passwordChangedAt: new Date() });
    await tx.orm.public.Session.where({ userId: target.id }).deleteAndCount();
    await tx.orm.public.LoginChallenge.where({ userId: target.id }).deleteAndCount();
    await tx.orm.public.UserSecurityEvent.create({
      userId: target.id,
      ...securityEvent(userActor(session.user.id), "password.reset", meta.ipAddress),
    });
  });
  await writeAudit({
    actor: session.user.id,
    action: "user.password",
    objectType: "user",
    objectId: target.id,
    after: { passwordChanged: true, mustChangePassword: input.requireChange },
  });
}

export async function assignUserAccess(session: AuthenticatedSession, raw: unknown) {
  const input = parseAuthInput(userAccessSchema, raw);
  const target = await loadTarget(input.userId);
  assertManageable(session, target);
  const role = await assignableRole(grantActor(session), input.roleId);
  if (role.id !== target.roleId && (await roleManagement([target.id])).managed.has(target.id)) {
    throw new AuthError("ROLE_MANAGED");
  }
  const orgId = await resolveCompany(input.orgId);
  const meta = await requestMeta();
  await db.transaction(async (tx) => {
    const count = await atomic.increment(tx, "User", { id: target.id, revision: input.revision }, { revision: 1 }, { roleId: role.id, orgId });
    if (!count) throw new AuthError("USER_CHANGED");
    await tx.orm.public.VirtualKey.where({ userId: target.id, projectId: null, memberId: null }).updateAndCount({ orgId });
  });
  await db.orm.public.UserSecurityEvent.create({
    userId: target.id,
    ...securityEvent(userActor(session.user.id), "role.changed", meta.ipAddress),
  });
  await writeAudit({
    actor: session.user.id,
    action: "role.assign",
    objectType: "user",
    objectId: target.id,
    before: { roleId: target.roleId, orgId: target.orgId },
    after: { roleId: role.id, orgId },
  });
}

export async function resetUserTwoFactor(session: AuthenticatedSession, raw: unknown) {
  const input = parseAuthInput(userSecurityResetSchema, raw);
  const target = await loadTarget(input.userId);
  assertManageable(session, target);
  await requireStepUp(session.user.id, input.code);
  const meta = await requestMeta();
  await db.transaction(async (tx) => {
    await tx.orm.public.UserTotp.where({ userId: target.id }).deleteAndCount();
    await reviseUser(tx, target.id, {});
    await tx.orm.public.UserPasskey.where({ userId: target.id }).deleteAndCount();
    await tx.orm.public.Session.where({ userId: target.id }).deleteAndCount();
    await tx.orm.public.LoginChallenge.where({ userId: target.id }).deleteAndCount();
    await tx.orm.public.UserSecurityEvent.create({
      userId: target.id,
      ...securityEvent(userActor(session.user.id), "2fa.reset", meta.ipAddress),
    });
  });
  await clearSecondFactorFailures(target.id);
  await writeAudit({
    actor: session.user.id,
    action: "user.2fa_reset",
    objectType: "user",
    objectId: target.id,
  });
}

export async function revokeUserSessions(session: AuthenticatedSession, userId: unknown) {
  const target = await loadTarget(userId);
  assertManageable(session, target);
  const meta = await requestMeta();
  const count = await db.orm.public.Session.where({ userId: target.id }).deleteAndCount();
  if (count) {
    await db.orm.public.UserSecurityEvent.create({
      userId: target.id,
      ...securityEvent(userActor(session.user.id), "sessions.revoked", meta.ipAddress),
    });
  }
  await writeAudit({
    actor: session.user.id,
    action: "user.sessions_revoked",
    objectType: "user",
    objectId: target.id,
    after: { revoked: count },
  });
  return { revoked: count };
}

export async function loadUsersConsole(): Promise<UsersConsolePayload> {
  return usersConsole(await requirePlatformPermission(PERMISSIONS.USERS_READ));
}

export async function changeUsers(
  permission: Permission,
  mutation: (session: AuthenticatedSession) => Promise<unknown>,
): Promise<UsersConsolePayload> {
  const session = await requirePlatformPermission(permission);
  await mutation(session);
  return usersConsole(session);
}
