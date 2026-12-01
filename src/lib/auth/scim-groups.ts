import "server-only";
import db from "@/lib/db/prisma";
import { isNoRows, isUniqueViolation } from "@/lib/db/errors";
import { escapeLike } from "@/lib/db/like";
import { writeAudit } from "@/lib/audit";
import { syncScimRoles } from "@/lib/auth/directory-roles";
import { parseScimFilter, scimFailure, scimMeta } from "@/lib/auth/scim";
import { asRecord } from "@/lib/gateway/core";
import { scimGroupResourceSchema, scimMembersSchema, scimPatchSchema, scimUserNameSchema } from "@/schemas/scim";
import type { ScimGroup, ScimGroupInput, ScimGroupOperation, ScimPage } from "@/types/scim";

export const SCIM_GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const SCIM_GROUP_PATH_PREFIX = `${SCIM_GROUP_SCHEMA}:`.toLowerCase();
const SCIM_ACTOR = "scim";
const GROUP_FILTERS = ["displayName", "externalId", "id"] as const;

type GroupMember = { user: { id: string; email: string } | null };
type GroupRecord = {
  id: string;
  displayName: string;
  externalId: string | null;
  createdAt: Date;
  updatedAt: Date;
  members?: GroupMember[];
};
type GroupWhere = { id?: string; externalId?: string; displayName?: string };

export function toScimGroup(group: GroupRecord): ScimGroup {
  return {
    schemas: [SCIM_GROUP_SCHEMA],
    id: group.id,
    displayName: group.displayName,
    ...(group.externalId ? { externalId: group.externalId } : {}),
    ...(group.members
      ? {
          members: group.members.flatMap(({ user }) =>
            user ? [{ value: user.id, display: user.email, type: "User" as const }] : [],
          ),
        }
      : {}),
    meta: scimMeta("Group", group),
  };
}

export function parseScimGroupBody(raw: unknown): ScimGroupInput {
  if (!asRecord(raw)) throw scimFailure(400, "request body must be a SCIM Group resource", "invalidSyntax");
  const parsed = scimGroupResourceSchema.safeParse(raw);
  if (!parsed.success) throw scimFailure(400, "invalid SCIM Group resource", "invalidValue");
  return {
    displayName: parsed.data.displayName,
    externalId: parsed.data.externalId || null,
    members: parsed.data.members ?? [],
  };
}

function memberIds(value: unknown): string[] {
  const parsed = scimMembersSchema.safeParse(value);
  if (!parsed.success) throw scimFailure(400, "members must be a list of { value }", "invalidValue");
  return parsed.data;
}

function groupPath(path: string) {
  const trimmed = path.trim();
  const local = trimmed.toLowerCase().startsWith(SCIM_GROUP_PATH_PREFIX)
    ? trimmed.slice(SCIM_GROUP_PATH_PREFIX.length)
    : trimmed;
  const match = local.match(/^([a-z][\w$-]*)(?:\[\s*value\s+eq\s+"([^"]*)"\s*\])?$/i);
  if (!match?.[1]) throw scimFailure(400, `unsupported path ${path}`, "invalidPath");
  return { attribute: match[1].toLowerCase(), member: match[2]?.trim() ?? null };
}

function groupOperation(op: "add" | "replace" | "remove", path: string, value: unknown): ScimGroupOperation[] {
  const target = groupPath(path);
  switch (target.attribute) {
    case "members":
      if (target.member !== null) {
        if (op !== "remove") throw scimFailure(400, `unsupported path ${path}`, "invalidPath");
        return [{ kind: "removeMembers", ids: [target.member] }];
      }
      if (op === "remove") return [{ kind: "removeMembers", ids: value === undefined ? null : memberIds(value) }];
      return [{ kind: op === "add" ? "addMembers" : "replaceMembers", ids: memberIds(value) }];
    case "displayname": {
      if (op === "remove" || target.member !== null) throw scimFailure(400, "displayName is required", "mutability");
      const name = scimUserNameSchema.safeParse(value);
      if (!name.success) throw scimFailure(400, "displayName must be a non-empty string", "invalidValue");
      return [{ kind: "displayName", value: name.data }];
    }
    case "externalid": {
      if (target.member !== null) throw scimFailure(400, `unsupported path ${path}`, "invalidPath");
      if (op === "remove") return [{ kind: "externalId", value: null }];
      const externalId = scimUserNameSchema.safeParse(value);
      if (!externalId.success) throw scimFailure(400, "externalId must be a non-empty string", "invalidValue");
      return [{ kind: "externalId", value: externalId.data }];
    }
    default:
      return [];
  }
}

export function parseScimGroupPatch(raw: unknown): ScimGroupOperation[] {
  const parsed = scimPatchSchema.safeParse(raw);
  if (!parsed.success) {
    throw scimFailure(400, "request body must be a SCIM PatchOp message", "invalidSyntax");
  }
  return parsed.data.Operations.flatMap(({ op, path, value }) => {
    if (path) return groupOperation(op, path, value);
    if (op === "remove") throw scimFailure(400, "remove requires a path", "noTarget");
    const record = asRecord(value);
    if (!record) throw scimFailure(400, `${op} without a path requires an object value`, "invalidValue");
    return Object.entries(record).flatMap(([key, item]) => groupOperation(op, key, item));
  });
}

export function applyGroupOperations(current: readonly string[], operations: readonly ScimGroupOperation[]) {
  let members = [...current];
  let displayName: string | undefined;
  let externalId: string | null | undefined;
  for (const operation of operations) {
    switch (operation.kind) {
      case "displayName":
        displayName = operation.value;
        break;
      case "externalId":
        externalId = operation.value;
        break;
      case "addMembers":
        members = [...new Set([...members, ...operation.ids])];
        break;
      case "replaceMembers":
        members = [...operation.ids];
        break;
      case "removeMembers": {
        const drop = operation.ids;
        members = drop ? members.filter((id) => !drop.includes(id)) : [];
        break;
      }
    }
  }
  return { members, displayName, externalId };
}

function groupWhere(filter: ReturnType<typeof parseScimFilter>): GroupWhere {
  if (!filter) return {};
  if (filter.attribute === "id") return { id: filter.value };
  if (filter.attribute === "externalId") return { externalId: filter.value };
  return { displayName: filter.value };
}

function scimGroups(where: GroupWhere) {
  const { displayName, ...exact } = where;
  const groups = db.orm.public.ScimGroup.where(exact);
  return displayName === undefined
    ? groups
    : groups.where((group) => group.displayName.ilike(escapeLike(displayName)));
}

function withGroupMembers(groups: ReturnType<typeof scimGroups>) {
  return groups.include("members", (members) =>
    members
      .select("createdAt")
      .include("user", (user) => user.select("id", "email"))
      .orderBy((member) => member.createdAt.asc()),
  );
}

function uniqueness(err: unknown): never {
  if (isUniqueViolation(err)) throw scimFailure(409, "displayName or externalId is already in use", "uniqueness");
  if (isNoRows(err)) throw scimFailure(404, "not found");
  throw err;
}

async function knownUsers(ids: readonly string[]): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await db.orm.public.User.where((user) => user.id.in([...ids])).select("id").all();
  const known = new Set(rows.map((row) => row.id));
  return ids.filter((id) => known.has(id));
}

export async function listScimGroups(filterParam: string | null, page: ScimPage, withMembers: boolean) {
  const where = groupWhere(parseScimFilter(filterParam, GROUP_FILTERS));
  const ordered = (groups: ReturnType<typeof scimGroups>) =>
    groups
      .orderBy((group) => group.displayName.asc())
      .offset(page.startIndex - 1)
      .limit(page.count);
  const [counted, groups] = await Promise.all([
    scimGroups(where).aggregate((group) => ({ total: group.count() })),
    page.count
      ? withMembers
        ? ordered(withGroupMembers(scimGroups(where))).all()
        : ordered(scimGroups(where)).all()
      : [],
  ]);
  return { total: counted.total, groups: groups as GroupRecord[] };
}

export async function getScimGroup(id: string, withMembers = true): Promise<GroupRecord | null> {
  return withMembers ? withGroupMembers(scimGroups({ id })).first() : scimGroups({ id }).first();
}

async function readGroup(id: string): Promise<GroupRecord & { members: GroupMember[] }> {
  const group = await withGroupMembers(scimGroups({ id })).first();
  if (!group) throw scimFailure(404, "not found");
  return group;
}

export async function createScimGroup(input: ScimGroupInput, ipAddress: string | null) {
  const members = await knownUsers(input.members);
  const created = await db
    .transaction(async (tx) => {
      const row = await tx.orm.public.ScimGroup.create({ displayName: input.displayName, externalId: input.externalId });
      if (members.length) {
        await tx.orm.public.ScimGroupMember.createAll(members.map((userId) => ({ groupId: row.id, userId })));
      }
      return row;
    })
    .catch(uniqueness);
  const group = await readGroup(created.id);
  await writeAudit({
    actor: SCIM_ACTOR,
    action: "scim.group.create",
    objectType: "scim_group",
    objectId: group.id,
    after: { displayName: group.displayName, externalId: group.externalId, members: members.length },
  });
  await syncScimRoles(members, ipAddress);
  return group;
}

async function writeGroup(
  id: string,
  next: { displayName?: string; externalId?: string | null; members: string[] },
  ipAddress: string | null,
) {
  const current = await getScimGroup(id);
  if (!current?.members) throw scimFailure(404, "not found");
  const before = current.members.flatMap(({ user }) => (user ? [user.id] : []));
  const members = await knownUsers(next.members);
  const added = members.filter((userId) => !before.includes(userId));
  const removed = before.filter((userId) => !members.includes(userId));
  await db
    .transaction(async (tx) => {
      if (removed.length) {
        await tx.orm.public.ScimGroupMember.where({ groupId: id })
          .where((member) => member.userId.in(removed))
          .deleteAndCount();
      }
      if (added.length) {
        await tx.orm.public.ScimGroupMember.createAll(
          added.map((userId) => ({ groupId: id, userId })),
          { onConflict: "skip" },
        );
      }
      const updated = await tx.orm.public.ScimGroup.where({ id }).update({
        ...(next.displayName !== undefined ? { displayName: next.displayName } : {}),
        ...(next.externalId !== undefined ? { externalId: next.externalId } : {}),
        updatedAt: new Date(),
      });
      if (!updated) throw scimFailure(404, "not found");
    })
    .catch(uniqueness);
  const group = await readGroup(id);
  await writeAudit({
    actor: SCIM_ACTOR,
    action: "scim.group.update",
    objectType: "scim_group",
    objectId: id,
    before: { displayName: current.displayName, externalId: current.externalId },
    after: { displayName: group.displayName, externalId: group.externalId, added, removed },
  });
  await syncScimRoles([...added, ...removed], ipAddress);
  return group;
}

export async function replaceScimGroup(id: string, input: ScimGroupInput, ipAddress: string | null) {
  return writeGroup(id, input, ipAddress);
}

export async function patchScimGroup(id: string, operations: ScimGroupOperation[], ipAddress: string | null) {
  const current = await db.orm.public.ScimGroupMember.where({ groupId: id }).select("userId").all();
  const next = applyGroupOperations(
    current.map((row) => row.userId),
    operations,
  );
  return writeGroup(id, next, ipAddress);
}

export async function deleteScimGroup(id: string, ipAddress: string | null) {
  const group = await getScimGroup(id);
  if (!group?.members) throw scimFailure(404, "not found");
  const deleted = await db.orm.public.ScimGroup.where({ id }).deleteAndCount().catch(uniqueness);
  if (!deleted) throw scimFailure(404, "not found");
  const members = group.members.flatMap(({ user }) => (user ? [user.id] : []));
  await writeAudit({
    actor: SCIM_ACTOR,
    action: "scim.group.delete",
    objectType: "scim_group",
    objectId: id,
    before: { displayName: group.displayName, externalId: group.externalId, members: members.length },
  });
  await syncScimRoles(members, ipAddress);
}
