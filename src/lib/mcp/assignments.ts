import "server-only";
import type { ModelAccessor, ModelCallbackTools } from "@prisma/orm-postgres/orm-client";
import type { Contract } from "@/generated/prisma/contract";
import db, { type Queryable } from "@/lib/db/prisma";
import { asStringArray } from "@/lib/gateway/core";
import { MCP_SCOPES } from "@/schemas/mcp";
import { toolSpecs } from "@/lib/mcp/client";
import { cleanGrant, defaultAccessOf, ruleAccessOf } from "@/lib/mcp/resolve";
import { textList } from "@/lib/utils/lists";

import type {
  McpAccessLevel,
  McpAssignmentInput,
  McpAssignmentSource,
  McpAssignmentView,
  McpRuleScope,
  McpTargetOption,
  McpTargetOptions,
} from "@/types/mcp";

const OPTION_LIMIT = 1000;

export const SHARED_RULE_KEY_KIND = "api";

const COLUMN = {
  org: "orgId",
  team: "teamId",
  project: "projectId",
  member: "memberId",
  user: "userId",
  key: "keyId",
} as const satisfies Record<McpRuleScope, string>;

type AssignmentFields = ModelAccessor<Contract, "McpAssignment", "public">;
type AssignmentTools = ModelCallbackTools<Contract, "McpAssignment", "public">;

export function sharedRuleRow(assignment: AssignmentFields, { fns }: AssignmentTools) {
  return fns.or(assignment.keyId.isNull(), assignment.key.some({ kind: SHARED_RULE_KEY_KIND }));
}

export const mcpAssignmentRules = db.orm.public.McpAssignment.fragment((assignments) =>
  assignments
    .select("orgId", "teamId", "projectId", "memberId", "userId", "keyId", "access", "extraTools", "blockedTools")
    .include("org", (org) => org.select("alias"))
    .include("team", (team) => team.select("alias", "orgId"))
    .include("project", (project) => project.select("alias", "orgId"))
    .include("member", (member) => member.select("name", "email", "orgId"))
    .include("user", (user) => user.select("username", "email", "orgId"))
    .include("key", (key) => key.select("keyAlias", "prefix", "orgId"))
    .orderBy((assignment) => assignment.createdAt.asc()),
);

export const mcpSharedRules = db.orm.public.McpAssignment.fragment((assignments) => assignments.where(sharedRuleRow).with(mcpAssignmentRules));

function target(row: McpAssignmentSource): { scope: McpRuleScope; id: string; label: string } | null {
  if (row.keyId) return { scope: "key", id: row.keyId, label: row.key?.keyAlias || row.key?.prefix || row.keyId };
  if (row.userId) return { scope: "user", id: row.userId, label: row.user?.username || row.user?.email || row.userId };
  if (row.memberId) return { scope: "member", id: row.memberId, label: row.member?.name || row.member?.email || row.memberId };
  if (row.projectId) return { scope: "project", id: row.projectId, label: row.project?.alias || row.projectId };
  if (row.teamId) return { scope: "team", id: row.teamId, label: row.team?.alias || row.teamId };
  if (row.orgId) return { scope: "org", id: row.orgId, label: row.org?.alias || row.orgId };
  return null;
}

export function assignmentViews(rows: McpAssignmentSource[]): McpAssignmentView[] {
  return rows.flatMap((row) => {
    const found = target(row);
    if (!found) return [];
    return [
      {
        ...found,
        access: ruleAccessOf(row.access),
        extraTools: asStringArray(row.extraTools),
        blockedTools: asStringArray(row.blockedTools),
      },
    ];
  });
}

function scoped<T extends { where(filter: { orgId: string }): T }>(query: T, company: string | null): T {
  return company ? query.where({ orgId: company }) : query;
}

export async function targetOptions(company: string | null): Promise<McpTargetOptions> {
  const [orgs, teams, projects, members, users, keys] = await Promise.all([
    (company ? db.orm.public.Organization.where({ id: company }) : db.orm.public.Organization)
      .select("id", "alias")
      .orderBy((org) => org.alias.asc())
      .all(),
    scoped(db.orm.public.Team.select("id", "alias", "orgId"), company)
      .include("org", (org) => org.select("alias"))
      .orderBy((team) => team.alias.asc())
      .all(),
    scoped(db.orm.public.Project.select("id", "alias", "orgId", "teamId"), company)
      .include("org", (org) => org.select("alias"))
      .orderBy((project) => project.alias.asc())
      .all(),
    scoped(db.orm.public.Member.select("id", "name", "email", "orgId", "teamId"), company)
      .include("org", (org) => org.select("alias"))
      .orderBy((member) => member.name.asc())
      .all(),
    scoped(db.orm.public.User.where({ blocked: false }).select("id", "username", "email", "orgId"), company)
      .include("org", (org) => org.select("alias"))
      .orderBy((user) => user.username.asc())
      .limit(OPTION_LIMIT)
      .all(),
    scoped(
      db.orm.public.VirtualKey.where({ kind: SHARED_RULE_KEY_KIND }).select(
        "id",
        "keyAlias",
        "prefix",
        "orgId",
        "teamId",
        "projectId",
        "memberId",
        "userId",
        "mcpServerIds",
      ),
      company,
    )
      .include("org", (org) => org.select("alias"))
      .orderBy((key) => key.createdAt.desc())
      .limit(OPTION_LIMIT)
      .all(),
  ]);
  const none: Omit<McpTargetOption, "id" | "label" | "detail"> = {
    orgId: "",
    teamId: "",
    projectId: "",
    memberId: "",
    userId: "",
    serverIds: [],
    narrowsOnly: false,
  };
  return {
    org: orgs.map((row) => ({ ...none, id: row.id, label: row.alias, detail: "" })),
    team: teams.map((row) => ({ ...none, id: row.id, label: row.alias, detail: row.org?.alias ?? "", orgId: row.orgId ?? "" })),
    project: projects.map((row) => ({
      ...none,
      id: row.id,
      label: row.alias,
      detail: row.org?.alias ?? "",
      orgId: row.orgId ?? "",
      teamId: row.teamId ?? "",
    })),
    member: members.map((row) => ({
      ...none,
      id: row.id,
      label: row.name || row.email,
      detail: row.org?.alias ?? "",
      orgId: row.orgId,
      teamId: row.teamId ?? "",
    })),
    user: users.map((row) => ({
      ...none,
      id: row.id,
      label: row.username || row.email,
      detail: row.org?.alias ?? row.email,
      orgId: row.orgId ?? "",
    })),
    key: keys.map((row) => ({
      ...none,
      id: row.id,
      label: row.keyAlias || row.prefix,
      detail: row.org?.alias ?? row.prefix,
      orgId: row.orgId ?? "",
      teamId: row.teamId ?? "",
      projectId: row.projectId ?? "",
      memberId: row.memberId ?? "",
      userId: !row.projectId && !row.memberId ? (row.userId ?? "") : "",
      serverIds: textList(row.mcpServerIds),
    })),
  };
}

function idsByScope(assignments: McpAssignmentInput[]): Record<McpRuleScope, string[]> {
  return Object.fromEntries(
    MCP_SCOPES.map((scope) => [scope, [...new Set(assignments.filter((row) => row.scope === scope).map((row) => row.id))]]),
  ) as Record<McpRuleScope, string[]>;
}

async function found(ids: string[], read: () => PromiseLike<{ id: string }[]>): Promise<number> {
  return ids.length ? (await read()).length : 0;
}

async function targetsExist(ids: Record<McpRuleScope, string[]>): Promise<boolean> {
  const counts = await Promise.all([
    found(ids.org, () =>
      db.orm.public.Organization.where((row) => row.id.in(ids.org))
        .select("id")
        .all(),
    ),
    found(ids.team, () =>
      db.orm.public.Team.where((row) => row.id.in(ids.team))
        .select("id")
        .all(),
    ),
    found(ids.project, () =>
      db.orm.public.Project.where((row) => row.id.in(ids.project))
        .select("id")
        .all(),
    ),
    found(ids.member, () =>
      db.orm.public.Member.where((row) => row.id.in(ids.member))
        .select("id")
        .all(),
    ),
    found(ids.user, () =>
      db.orm.public.User.where((row) => row.id.in(ids.user))
        .select("id")
        .all(),
    ),
    found(ids.key, () =>
      db.orm.public.VirtualKey.where({ kind: SHARED_RULE_KEY_KIND })
        .where((row) => row.id.in(ids.key))
        .select("id")
        .all(),
    ),
  ]);
  return MCP_SCOPES.every((scope, index) => counts[index] === ids[scope].length);
}

export function uniqueAssignments(assignments: McpAssignmentInput[], known?: ReadonlySet<string>): McpAssignmentInput[] {
  const seen = new Map<string, McpAssignmentInput>();
  for (const row of assignments) {
    const grant = cleanGrant(row, known);
    const key = `${row.scope}:${row.id}`;
    if (grant) seen.set(key, { scope: row.scope, id: row.id, ...grant });
    else seen.delete(key);
  }
  return [...seen.values()];
}

export function assignmentData(serverId: string, row: McpAssignmentInput) {
  return {
    serverId,
    [COLUMN[row.scope]]: row.id,
    access: row.access,
    extraTools: row.extraTools,
    blockedTools: row.blockedTools,
  };
}

async function savedAccess(q: Queryable, serverId: string) {
  return q.orm.public.McpServer.where({ id: serverId })
    .select("global", "globalAccess")
    .include("assignments", (assignments) => assignments.with(mcpSharedRules))
    .first();
}

export function defaultAccessData(level: McpAccessLevel): { global: boolean; globalAccess?: McpAccessLevel } {
  return level === "none" ? { global: false } : { global: true, globalAccess: level };
}

async function knownTools(serverId: string): Promise<Set<string> | null> {
  const server = await db.orm.public.McpServer.where({ id: serverId }).select("tools").first();
  return server ? new Set(toolSpecs(server.tools).map((tool) => tool.name)) : null;
}

type SavedAccess = { defaultAccess: McpAccessLevel; assignments: McpAssignmentView[] };

async function targetsInCompany(rows: McpAssignmentInput[], orgId: string): Promise<boolean> {
  const ids = idsByScope(rows);
  if (ids.org.some((id) => id !== orgId)) return false;
  const [teams, projects, members, users, keys] = await Promise.all([
    found(ids.team, () =>
      db.orm.public.Team.where({ orgId })
        .where((row) => row.id.in(ids.team))
        .select("id")
        .all(),
    ),
    found(ids.project, () =>
      db.orm.public.Project.where({ orgId })
        .where((row) => row.id.in(ids.project))
        .select("id")
        .all(),
    ),
    found(ids.member, () =>
      db.orm.public.Member.where({ orgId })
        .where((row) => row.id.in(ids.member))
        .select("id")
        .all(),
    ),
    found(ids.user, () =>
      db.orm.public.User.where({ orgId })
        .where((row) => row.id.in(ids.user))
        .select("id")
        .all(),
    ),
    found(ids.key, () =>
      db.orm.public.VirtualKey.where({ orgId })
        .where((row) => row.id.in(ids.key))
        .select("id")
        .all(),
    ),
  ]);
  return (
    teams === ids.team.length &&
    projects === ids.project.length &&
    members === ids.member.length &&
    users === ids.user.length &&
    keys === ids.key.length
  );
}

export function holderOrg(row: {
  orgId: string | null;
  team?: { orgId: string | null } | null;
  project?: { orgId: string | null } | null;
  member?: { orgId: string } | null;
  user?: { orgId: string | null } | null;
  key?: { orgId: string | null } | null;
}): string | null {
  return row.orgId || row.team?.orgId || row.project?.orgId || row.member?.orgId || row.user?.orgId || row.key?.orgId || null;
}

export async function replaceMcpAssignments(
  serverId: string,
  defaultAccess: McpAccessLevel,
  assignments: McpAssignmentInput[],
): Promise<SavedAccess | null> {
  const known = await knownTools(serverId);
  if (!known) return null;
  const rows = uniqueAssignments(assignments, known);
  if (!(await targetsExist(idsByScope(rows)))) return null;
  const data = rows.map((row) => assignmentData(serverId, row));
  const saved = await db.transaction(async (tx) => {
    const exists = await tx.orm.public.McpServer.where({ id: serverId }).select("id").first();
    if (!exists) return null;
    await tx.orm.public.McpAssignment.where({ serverId }).where(sharedRuleRow).deleteAndCount();
    if (data.length) await tx.orm.public.McpAssignment.createAndCount(data);
    const updated = await tx.orm.public.McpServer.where({ id: serverId }).select("id").update(defaultAccessData(defaultAccess));
    return updated ? savedAccess(tx, serverId) : null;
  });
  return saved ? { defaultAccess: defaultAccessOf(saved), assignments: assignmentViews(saved.assignments) } : null;
}

export async function replaceCompanyMcpAssignments(
  serverId: string,
  orgId: string,
  assignments: McpAssignmentInput[],
): Promise<SavedAccess | null> {
  const known = await knownTools(serverId);
  if (!known) return null;
  const rows = uniqueAssignments(assignments, known);
  if (!(await targetsExist(idsByScope(rows)))) return null;
  if (!(await targetsInCompany(rows, orgId))) return null;
  const current = await db.orm.public.McpAssignment.where({ serverId })
    .where(sharedRuleRow)
    .select("id", "orgId")
    .include("team", (team) => team.select("orgId"))
    .include("project", (project) => project.select("orgId"))
    .include("member", (member) => member.select("orgId"))
    .include("user", (user) => user.select("orgId"))
    .include("key", (key) => key.select("orgId"))
    .all();
  const drop = current.filter((row) => holderOrg(row) === orgId).map((row) => row.id);
  const data = rows.map((row) => assignmentData(serverId, row));
  const saved = await db.transaction(async (tx) => {
    const exists = await tx.orm.public.McpServer.where({ id: serverId }).select("id").first();
    if (!exists) return null;
    if (drop.length) await tx.orm.public.McpAssignment.where((row) => row.id.in(drop)).deleteAndCount();
    if (data.length) await tx.orm.public.McpAssignment.createAndCount(data);
    return savedAccess(tx, serverId);
  });

  return saved ? { defaultAccess: defaultAccessOf(saved), assignments: assignmentViews(saved.assignments) } : null;
}
