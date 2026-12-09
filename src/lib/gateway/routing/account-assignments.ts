import "server-only";
import db from "@/lib/db/prisma";
import { ASSIGNMENT_SCOPES } from "@/lib/gateway/routing/account-access";
import type { AssignmentInput, AssignmentOptions, AssignmentScope, AssignmentSource, AssignmentTarget } from "@/types/providers";

const OPTION_LIMIT = 1000;

export const ASSIGNMENT_FIELDS = ["orgId", "teamId", "projectId", "memberId", "keyId"] as const;

const COLUMN = {
  org: "orgId",
  team: "teamId",
  project: "projectId",
  member: "memberId",
  key: "keyId",
} as const satisfies Record<AssignmentScope, string>;

export function assignmentTargets(rows: AssignmentSource[]): AssignmentTarget[] {
  return rows.flatMap((row): AssignmentTarget[] => {
    if (row.keyId) return [{ scope: "key", id: row.keyId, label: row.key?.keyAlias || row.key?.prefix || row.keyId }];
    if (row.memberId) {
      return [{ scope: "member", id: row.memberId, label: row.member?.name || row.member?.email || row.memberId }];
    }
    if (row.projectId) return [{ scope: "project", id: row.projectId, label: row.project?.alias || row.projectId }];
    if (row.teamId) return [{ scope: "team", id: row.teamId, label: row.team?.alias || row.teamId }];
    if (row.orgId) return [{ scope: "org", id: row.orgId, label: row.org?.alias || row.orgId }];
    return [];
  });
}

export async function assignmentOptions(): Promise<AssignmentOptions> {
  const [orgs, teams, projects, members, keys] = await Promise.all([
    db.orm.public.Organization.select("id", "alias")
      .orderBy((org) => org.alias.asc())
      .all(),
    db.orm.public.Team.select("id", "alias")
      .include("org", (org) => org.select("alias"))
      .orderBy((team) => team.alias.asc())
      .all(),
    db.orm.public.Project.select("id", "alias")
      .include("org", (org) => org.select("alias"))
      .orderBy((project) => project.alias.asc())
      .all(),
    db.orm.public.Member.select("id", "name", "email")
      .include("org", (org) => org.select("alias"))
      .orderBy((member) => member.name.asc())
      .all(),
    db.orm.public.VirtualKey.where({ kind: "api" })
      .where((key) => key.connectShare.none())
      .select("id", "keyAlias", "prefix")
      .include("org", (org) => org.select("alias"))
      .orderBy((key) => key.createdAt.desc())
      .limit(OPTION_LIMIT)
      .all(),
  ]);
  return {
    org: orgs.map((row) => ({ id: row.id, label: row.alias })),
    team: teams.map((row) => ({ id: row.id, label: row.alias, detail: row.org?.alias ?? "" })),
    project: projects.map((row) => ({ id: row.id, label: row.alias, detail: row.org?.alias ?? "" })),
    member: members.map((row) => ({ id: row.id, label: row.name || row.email, detail: row.org?.alias ?? "" })),
    key: keys.map((row) => ({ id: row.id, label: row.keyAlias || row.prefix, detail: row.org?.alias ?? row.prefix })),
  };
}

function idsOf(targets: AssignmentInput[], scope: AssignmentScope): string[] {
  return [...new Set(targets.filter((target) => target.scope === scope).map((target) => target.id))];
}

function targetIds(targets: AssignmentInput[]): Record<AssignmentScope, string[]> {
  return Object.fromEntries(ASSIGNMENT_SCOPES.map((scope) => [scope, idsOf(targets, scope)])) as Record<
    AssignmentScope,
    string[]
  >;
}

export function assignmentColumns(targets: AssignmentInput[]): Partial<Record<(typeof COLUMN)[AssignmentScope], string>>[] {
  const ids = targetIds(targets);
  return ASSIGNMENT_SCOPES.flatMap((scope) => ids[scope].map((id) => ({ [COLUMN[scope]]: id })));
}

export async function targetsMissing(targets: AssignmentInput[]): Promise<boolean> {
  return missingTargets(targetIds(targets));
}

async function missingTargets(ids: Record<AssignmentScope, string[]>): Promise<boolean> {
  const count = async (pending: Promise<{ found: number }>) => (await pending).found;
  const counts = await Promise.all([
    ids.org.length ? count(db.orm.public.Organization.where((row) => row.id.in(ids.org)).aggregate((a) => ({ found: a.count() }))) : 0,
    ids.team.length ? count(db.orm.public.Team.where((row) => row.id.in(ids.team)).aggregate((a) => ({ found: a.count() }))) : 0,
    ids.project.length
      ? count(db.orm.public.Project.where((row) => row.id.in(ids.project)).aggregate((a) => ({ found: a.count() })))
      : 0,
    ids.member.length
      ? count(db.orm.public.Member.where((row) => row.id.in(ids.member)).aggregate((a) => ({ found: a.count() })))
      : 0,
    ids.key.length ? count(db.orm.public.VirtualKey.where((row) => row.id.in(ids.key)).aggregate((a) => ({ found: a.count() }))) : 0,
  ]);
  return ASSIGNMENT_SCOPES.some((scope, index) => counts[index] !== ids[scope].length);
}

export async function replaceAssignments(
  providerId: string,
  restricted: boolean,
  targets: AssignmentInput[],
): Promise<{ restricted: boolean; assignments: AssignmentTarget[] } | null> {
  if (await targetsMissing(targets)) return null;
  const data = assignmentColumns(targets).map((columns) => ({ providerId, ...columns }));
  const row = await db.transaction(async (tx) => {
    const exists = await tx.orm.public.ProviderConnection.select("id").where({ id: providerId }).first();
    if (!exists) return null;
    await tx.orm.public.ProviderAssignment.where({ providerId }).deleteAndCount();
    if (data.length) await tx.orm.public.ProviderAssignment.createAndCount(data);
    await tx.orm.public.ProviderConnection.where({ id: providerId }).updateAndCount({ restricted });
    return tx.orm.public.ProviderConnection.select("restricted")
      .include("assignments", (assignments) =>
        assignments
          .select(...ASSIGNMENT_FIELDS)
          .include("org", (org) => org.select("alias"))
          .include("team", (team) => team.select("alias"))
          .include("project", (project) => project.select("alias"))
          .include("member", (member) => member.select("name", "email"))
          .include("key", (key) => key.select("keyAlias", "prefix"))
          .orderBy((row) => row.createdAt.asc()),
      )
      .where({ id: providerId })
      .first();
  });
  return row ? { restricted: row.restricted, assignments: assignmentTargets(row.assignments) } : null;
}
