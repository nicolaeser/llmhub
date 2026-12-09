import "server-only";
import db from "@/lib/db/prisma";
import { isForeignKeyViolation, isUniqueViolation } from "@/lib/db/errors";
import { atomic } from "@/lib/db/sql";
import { AuthError, parseAuthInput } from "@/lib/auth/errors";
import {
  assertCanGrant,
  assertCanManage,
  canGrant,
  canManage,
  grantActor,
} from "@/lib/auth/grants";
import { requirePlatformPermission } from "@/lib/auth/guards";
import {
  isRoleTemplateKey,
  permissionList,
  platformOnlyPermissions,
  permissions,
  PERMISSIONS,
  roleTemplateKeys,
  roleTemplates,
  sortPermissions,
} from "@/lib/auth/permissions";
import { writeAudit } from "@/lib/audit";
import {
  idSchema,
  roleRevisionSchema,
  roleTemplateKeySchema,
  roleUpdateSchema,
  roleWriteSchema,
} from "@/schemas/auth";
import type {
  AuthenticatedSession,
  GrantActor,
  RoleOption,
  RoleSummary,
  RolesConsolePayload,
  RoleTemplateKey,
} from "@/types/auth";

const templateOrder = (key: string | null) => {
  const index = roleTemplateKeys.indexOf(key as RoleTemplateKey);
  return index === -1 ? roleTemplateKeys.length : index;
};

async function findRole(roleId: unknown) {
  const id = parseAuthInput(idSchema, roleId);
  const role = await db.orm.public.Role.where({ id }).first();
  if (!role) throw new AuthError("ROLE_NOT_FOUND");
  return role;
}

export async function listRoles(actor: GrantActor): Promise<RoleSummary[]> {
  const rows = await db.orm.public.Role.orderBy((role) => role.createdAt.asc())
    .include("users", (users) => users.count())
    .all();
  return rows
    .sort((a, b) => templateOrder(a.templateKey) - templateOrder(b.templateKey))
    .map((role) => {
      const granted = permissionList(role.permissions);
      const templateKey = isRoleTemplateKey(role.templateKey) ? role.templateKey : null;
      const editable = canManage(actor, granted);
      return {
        id: role.id,
        templateKey,
        name: role.name,
        description: role.description,
        permissions: granted,
        memberCount: role.users,
        revision: role.revision,
        editable,
        resettable: editable && templateKey !== null && canGrant(actor, roleTemplates[templateKey]),
      };
    });
}

export async function roleOptions(actor: GrantActor): Promise<RoleOption[]> {
  const rows = await db.orm.public.Role.orderBy((role) => role.createdAt.asc()).all();
  return rows
    .sort((a, b) => templateOrder(a.templateKey) - templateOrder(b.templateKey))
    .map((role) => ({
      id: role.id,
      templateKey: isRoleTemplateKey(role.templateKey) ? role.templateKey : null,
      name: role.name,
      assignable: canGrant(actor, permissionList(role.permissions)),
    }));
}

export async function createRole(actor: GrantActor, actorUserId: string, raw: unknown) {
  const input = parseAuthInput(roleWriteSchema, raw);
  if (!input.name) throw new AuthError("NAME_REQUIRED");
  const granted = sortPermissions(input.permissions);
  assertCanGrant(actor, granted);
  try {
    const role = await db.orm.public.Role.select("id").create({
      name: input.name,
      description: input.description || null,
      permissions: granted,
    });
    await writeAudit({
      actor: actorUserId,
      action: "role.create",
      objectType: "role",
      objectId: role.id,
      after: { name: input.name, permissions: granted },
    });
    return role;
  } catch (error) {
    if (isUniqueViolation(error)) throw new AuthError("ROLE_EXISTS");
    throw error;
  }
}

export async function updateRole(
  actor: GrantActor,
  actorUserId: string,
  roleId: unknown,
  raw: unknown,
) {
  const input = parseAuthInput(roleUpdateSchema, raw);
  const role = await findRole(roleId);
  assertCanManage(actor, permissionList(role.permissions), "ROLE_PROTECTED");
  if (!role.templateKey && !input.name) throw new AuthError("NAME_REQUIRED");
  const granted = sortPermissions(input.permissions);
  assertCanGrant(actor, granted);
  let count: number;
  try {
    count = await atomic.increment(
      db,
      "Role",
      { id: role.id, revision: input.revision },
      { revision: 1 },
      { name: input.name, description: input.description || null, permissions: granted },
    );
  } catch (error) {
    if (isUniqueViolation(error)) throw new AuthError("ROLE_EXISTS");
    throw error;
  }
  if (!count) throw new AuthError("ROLE_CHANGED");
  await writeAudit({
    actor: actorUserId,
    action: "role.update",
    objectType: "role",
    objectId: role.id,
    before: { name: role.name, permissions: permissionList(role.permissions) },
    after: { name: input.name, permissions: granted },
  });
  return { id: role.id };
}

export async function deleteRole(actor: GrantActor, actorUserId: string, roleId: unknown) {
  const role = await findRole(roleId);
  assertCanManage(actor, permissionList(role.permissions), "ROLE_PROTECTED");
  let count: number;
  try {
    count = await db.orm.public.Role.where({ id: role.id })
      .where((row) => row.users.none())
      .deleteAndCount();
  } catch (error) {
    if (isForeignKeyViolation(error)) throw new AuthError("ROLE_IN_USE");
    throw error;
  }
  if (!count) {
    const still = await db.orm.public.Role.where({ id: role.id }).select("id").first();
    throw new AuthError(still ? "ROLE_IN_USE" : "ROLE_NOT_FOUND");
  }
  await writeAudit({
    actor: actorUserId,
    action: "role.delete",
    objectType: "role",
    objectId: role.id,
    before: { name: role.name, templateKey: role.templateKey },
  });
  return { deleted: true as const };
}

export async function resetRoleToTemplate(
  actor: GrantActor,
  actorUserId: string,
  roleId: unknown,
  revision: unknown,
) {
  const expected = parseAuthInput(roleRevisionSchema, revision);
  const role = await findRole(roleId);
  if (!isRoleTemplateKey(role.templateKey)) throw new AuthError("ROLE_NOT_TEMPLATE");
  const granted = [...roleTemplates[role.templateKey]];
  assertCanManage(actor, permissionList(role.permissions), "ROLE_PROTECTED");
  assertCanGrant(actor, granted);
  const count = await atomic.increment(
    db,
    "Role",
    { id: role.id, revision: expected },
    { revision: 1 },
    { name: null, description: null, permissions: granted },
  );
  if (!count) throw new AuthError("ROLE_CHANGED");
  await writeAudit({
    actor: actorUserId,
    action: "role.reset",
    objectType: "role",
    objectId: role.id,
    after: { templateKey: role.templateKey, permissions: granted },
  });
  return { id: role.id };
}

export async function restoreRoleTemplate(actor: GrantActor, actorUserId: string, key: unknown) {
  const templateKey = parseAuthInput(roleTemplateKeySchema, key);
  const granted = [...roleTemplates[templateKey]];
  assertCanGrant(actor, granted);
  try {
    const role = await db.orm.public.Role.select("id").create({ templateKey, permissions: granted });
    await writeAudit({
      actor: actorUserId,
      action: "role.create",
      objectType: "role",
      objectId: role.id,
      after: { templateKey, permissions: granted },
    });
    return role;
  } catch (error) {
    if (isUniqueViolation(error)) throw new AuthError("ROLE_EXISTS");
    throw error;
  }
}

export async function templateRoleId(key: RoleTemplateKey): Promise<string | null> {
  const role = await db.orm.public.Role.where({ templateKey: key }).select("id").first();
  return role?.id ?? null;
}

export async function loadRolesConsole(): Promise<RolesConsolePayload> {
  const actor = grantActor(await requirePlatformPermission(PERMISSIONS.ROLES_MANAGE));
  const [roles, templates] = await Promise.all([
    listRoles(actor),
    db.orm.public.Role.where((role) => role.templateKey.isNotNull()).select("templateKey").all(),
  ]);
  const present = new Set(templates.map((row) => row.templateKey));
  return {
    roles,
    platformOnly: platformOnlyPermissions(),
    grantable: actor.isOwner ? [...permissions] : [...actor.permissions],
    missingTemplates: roleTemplateKeys.filter((key) => !present.has(key) && canGrant(actor, roleTemplates[key])),
  };
}

export async function changeRole(
  mutation: (session: AuthenticatedSession) => Promise<{ id: string }>,
): Promise<{ role: RoleSummary }> {
  const session = await requirePlatformPermission(PERMISSIONS.ROLES_MANAGE);
  const { id } = await mutation(session);
  const role = (await listRoles(grantActor(session))).find((row) => row.id === id);
  if (!role) throw new AuthError("ROLE_NOT_FOUND");
  return { role };
}
