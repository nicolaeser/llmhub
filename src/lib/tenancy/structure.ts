import "server-only";

import type { ZodType } from "zod";
import db, { type Tx } from "@/lib/db/prisma";
import { escapeLike } from "@/lib/db/like";
import { requirePermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { assertPlatform, companyOf, inCompany, keyScope } from "@/lib/auth/scope";
import { writeAudit } from "@/lib/audit";
import { getEnterprise } from "@/lib/settings/enterprise";
import { mailEnabled } from "@/lib/mail/send";
import { money } from "@/lib/utils/money";
import { textList } from "@/lib/utils/lists";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import type {
  BudgetKind,
  CompanyDirectory,
  MemberInput,
  ProjectInput,
  StructurePayload,
  TenancyKind,
} from "@/types/structure";
import {
  assertInCompany,
  cleanAlias,
  cleanEmail,
  cleanLimit,
  cleanText,
  companyFor,
  departmentFor,
} from "@/lib/tenancy/guards";
import { HOLDER_FIELDS, budgetView } from "@/lib/tenancy/budgets";
import { canReport, reportViews } from "@/lib/reports/manage";
import { forgetCompanyLabelKeys } from "@/lib/gateway/billing/label-keys";
import { cleanLabelKeys } from "@/lib/usage/labels";
import { managesMcpRules, seesMcp } from "@/lib/mcp/scope";
import { revokeMemberMcpLogins } from "@/lib/mcp/oauth-revoke";
import { pauseEnd, pauseSnapshot, pauseView } from "@/lib/keys/pause";
import { pauseNodeSchema, resumeNodeSchema } from "@/schemas/tenancy";

const NODE_KINDS: readonly string[] = ["org", "team", "project", "member"];

function isNodeKind(value: unknown): value is TenancyKind {
  return typeof value === "string" && NODE_KINDS.includes(value);
}

async function structurePayload(session: AuthenticatedSession, only?: string): Promise<StructurePayload> {
  const now = new Date();
  const company = companyOf(session);
  const orgId = company ?? only ?? null;
  const inScope = orgId ? { orgId } : {};
  const seesKeys = hasPerm(session.permissions, PERMISSIONS.KEYS_READ);
  const managesKeys = hasPerm(session.permissions, PERMISSIONS.KEYS_MANAGE);
  const seesReports = hasPerm(session.permissions, PERMISSIONS.SPEND_READ_ALL);
  const [orgs, teams, projects, members, users, keys, temps, enterprise, reports] = await Promise.all([
    db.orm.public.Organization.where(orgId ? { id: orgId } : {})
      .orderBy((row) => row.alias.asc())
      .all(),
    db.orm.public.Team.where(inScope)
      .orderBy((row) => row.alias.asc())
      .all(),
    db.orm.public.Project.where(inScope)
      .orderBy((row) => row.alias.asc())
      .all(),
    db.orm.public.Member.where(inScope)
      .orderBy((row) => row.name.asc())
      .all(),
    db.orm.public.User.where(inScope)
      .orderBy((row) => row.username.asc())
      .select(...HOLDER_FIELDS, "username", "orgId")
      .all(),
    seesKeys
      ? db.orm.public.VirtualKey.where({ ...keyScope(session), ...inScope, kind: "api" })
          .where((key) => key.connectShare.none())
          .orderBy((row) => row.keyAlias.asc())
          .all()
      : Promise.resolve([]),
    db.orm.public.TempBudget.where((row) => row.until.gt(now))
      .orderBy((row) => row.until.asc())
      .all(),
    getEnterprise(),
    seesReports
      ? reportViews(session, now).then((rows) => (orgId ? rows.filter((row) => row.orgId === orgId) : rows))
      : Promise.resolve([]),
  ]);
  const boosts = (kind: BudgetKind, id: string) =>
    temps
      .filter((row) => row.entityType === kind && row.entityId === id)
      .map((row) => ({ id: row.id, amount: money(row.amount), until: row.until }));
  return {
    platformLabelKeys: enterprise.label_keys ?? [],
    orgs: orgs.map((row) => ({
      id: row.id,
      alias: row.alias,
      ...pauseView(row, now),
      budget: budgetView(row, boosts("org", row.id), now),
      labelKeys: textList(row.labelKeys),
    })),
    teams: teams.map((row) => ({
      id: row.id,
      alias: row.alias,
      orgId: row.orgId ?? "",
      rpmLimit: row.rpmLimit,
      tpmLimit: row.tpmLimit,
      ...pauseView(row, now),
      budget: budgetView(row, boosts("team", row.id), now),
    })),
    projects: projects.map((row) => ({
      id: row.id,
      alias: row.alias,
      orgId: row.orgId ?? "",
      teamId: row.teamId ?? "",
      owner: row.owner,
      ...pauseView(row, now),
      budget: budgetView(row, boosts("project", row.id), now),
    })),
    members: members.map((row) => ({
      id: row.id,
      alias: row.name,
      email: row.email,
      orgId: row.orgId,
      teamId: row.teamId ?? "",
      blocked: row.blocked,
      logContent: row.logContent,
      ...pauseView(row, now),
      budget: budgetView(row, boosts("member", row.id), now),
    })),
    users: users.map((row) => ({
      id: row.id,
      alias: row.username,
      orgId: row.orgId ?? "",
      budget: budgetView(row, boosts("user", row.id), now),
    })),
    keys: keys.map((row) => ({
      id: row.id,
      alias: row.keyAlias || row.prefix,
      prefix: row.prefix,
      userId: row.userId ?? "",
      orgId: row.orgId ?? "",
      teamId: row.teamId ?? "",
      projectId: row.projectId ?? "",
      memberId: row.memberId ?? "",
      blocked: row.blocked,
      ...pauseView(row, now),
      budget: budgetView(row, boosts("key", row.id), now),
    })),
    thresholds: enterprise.budget_alert_thresholds ?? [50, 80, 100],
    companyId: company ?? "",
    canManage: hasPerm(session.permissions, PERMISSIONS.TENANCY_MANAGE),
    canBudget: hasPerm(session.permissions, PERMISSIONS.BUDGETS_MANAGE),
    canSeeKeys: seesKeys,
    canManageKeys: seesKeys && managesKeys,
    canCreateKeys: seesKeys && managesKeys && hasPerm(session.permissions, PERMISSIONS.TENANCY_MANAGE),
    canMcp: seesKeys && managesMcpRules(session, company),
    canSeeMcp: seesMcp(session),
    reports,
    canSeeReports: seesReports,
    canReport: canReport(session),
    canSeeSettings: !company && hasPerm(session.permissions, PERMISSIONS.SETTINGS_READ),
    canSeeUsers: !company && hasPerm(session.permissions, PERMISSIONS.USERS_READ),
    canSeeUsage: hasPerm(session.permissions, PERMISSIONS.SPEND_READ),
    canSeePolicies: hasPerm(session.permissions, PERMISSIONS.SETTINGS_READ),
    mailEnabled: mailEnabled(),
  };
}

async function mutate(
  permission: Permission,
  change: (session: AuthenticatedSession) => Promise<void>,
): Promise<StructurePayload> {
  const session = await requirePermission(permission);
  await change(session);
  return structurePayload(await requirePermission(PERMISSIONS.TENANCY_READ));
}

async function assertUniqueAlias(kind: TenancyKind, alias: string, id: string | null, orgId: string | null) {
  const pattern = escapeLike(alias);
  const clash =
    kind === "org"
      ? await db.orm.public.Organization.where((row, { fns }) =>
          fns.and(row.alias.ilike(pattern), ...(id ? [row.id.neq(id)] : [])),
        )
          .select("id")
          .first()
      : kind === "team"
        ? await db.orm.public.Team.where((row, { fns }) =>
            fns.and(
              row.alias.ilike(pattern),
              orgId === null ? row.orgId.isNull() : row.orgId.eq(orgId),
              ...(id ? [row.id.neq(id)] : []),
            ),
          )
            .select("id")
            .first()
        : kind === "project"
          ? await db.orm.public.Project.where((row, { fns }) =>
              fns.and(
              row.alias.ilike(pattern),
              orgId === null ? row.orgId.isNull() : row.orgId.eq(orgId),
              ...(id ? [row.id.neq(id)] : []),
            ),
            )
              .select("id")
              .first()
          : null;
  if (clash) throw new Error("ALIAS_EXISTS");
}

export async function loadStructure() {
  return structurePayload(await requirePermission(PERMISSIONS.TENANCY_READ));
}

export async function loadCompany(orgId: string) {
  const session = await requirePermission(PERMISSIONS.TENANCY_READ);
  const id = typeof orgId === "string" ? orgId.trim() : "";
  if (!id || !inCompany(session, id)) throw new Error("NOT_FOUND");
  const payload = await structurePayload(session, id);
  if (!payload.orgs.length) throw new Error("NOT_FOUND");
  return payload;
}

export async function loadCompanyDirectory(): Promise<CompanyDirectory> {
  const session = await requirePermission(PERMISSIONS.TENANCY_READ);
  const canSeeKeys = hasPerm(session.permissions, PERMISSIONS.KEYS_READ);
  const flags = { canManage: hasPerm(session.permissions, PERMISSIONS.TENANCY_MANAGE), canSeeKeys };
  if (companyOf(session)) return { rows: [], ...flags };
  const now = new Date();
  const [orgs, teams, projects, members, keys, temps] = await Promise.all([
    db.orm.public.Organization.orderBy((row) => row.alias.asc()).all(),
    db.orm.public.Team.groupBy("orgId").aggregate((aggregate) => ({ count: aggregate.count() })),
    db.orm.public.Project.groupBy("orgId").aggregate((aggregate) => ({ count: aggregate.count() })),
    db.orm.public.Member.groupBy("orgId").aggregate((aggregate) => ({ count: aggregate.count() })),
    canSeeKeys
      ? db.orm.public.VirtualKey.where({ ...keyScope(session), kind: "api" })
          .groupBy("orgId")
          .aggregate((aggregate) => ({ count: aggregate.count() }))
      : Promise.resolve([]),
    db.orm.public.TempBudget.where({ entityType: "org" })
      .where((row) => row.until.gt(now))
      .orderBy((row) => row.until.asc())
      .all(),
  ]);
  const tally = (rows: { orgId: string | null; count: number }[]) => new Map(rows.map((row) => [row.orgId ?? "", row.count]));
  const [teamCount, projectCount, memberCount, keyCount] = [tally(teams), tally(projects), tally(members), tally(keys)];
  return {
    rows: orgs.map((row) => ({
      id: row.id,
      alias: row.alias,
      ...pauseView(row, now),
      budget: budgetView(
        row,
        temps
          .filter((temp) => temp.entityId === row.id)
          .map((temp) => ({ id: temp.id, amount: money(temp.amount), until: temp.until })),
        now,
      ),
      teams: teamCount.get(row.id) ?? 0,
      projects: projectCount.get(row.id) ?? 0,
      members: memberCount.get(row.id) ?? 0,
      keys: keyCount.get(row.id) ?? 0,
    })),
    ...flags,
  };
}

export async function locateNode(input: { kind: TenancyKind; id: string }): Promise<{ orgId: string }> {
  const session = await requirePermission(PERMISSIONS.TENANCY_READ);
  if (!isNodeKind(input?.kind)) throw new Error("UNKNOWN_ENTITY_TYPE");
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!id) throw new Error("MISSING_ID");
  const row =
    input.kind === "org"
      ? await db.orm.public.Organization.where({ id })
          .select("id")
          .first()
          .then((org) => (org ? { orgId: org.id } : null))
      : input.kind === "team"
        ? await db.orm.public.Team.where({ id }).select("orgId").first()
        : input.kind === "project"
          ? await db.orm.public.Project.where({ id }).select("orgId").first()
          : await db.orm.public.Member.where({ id }).select("orgId").first();
  if (!row?.orgId || !inCompany(session, row.orgId)) throw new Error("NOT_FOUND");
  return { orgId: row.orgId };
}

async function writeOrg(session: AuthenticatedSession, input: { id?: string; alias: string }) {
  assertPlatform(session);
  const alias = cleanAlias(input.alias);
  const id = input.id?.trim() || null;
  const existing = id ? await db.orm.public.Organization.where({ id }).first() : null;
  if (id && !existing) throw new Error("NOT_FOUND");
  await assertUniqueAlias("org", alias, id, null);
  const row = existing
    ? found(await db.orm.public.Organization.where({ id: existing.id }).update({ alias }))
    : await db.orm.public.Organization.create({ alias });
  await writeAudit({
    actor: session.user.id,
    action: existing ? "org.update" : "org.create",
    objectType: "org",
    objectId: row.id,
    before: existing ? { alias: existing.alias } : undefined,
    after: { alias: row.alias },
  });
  return { id: row.id, alias: row.alias };
}

export async function saveOrg(input: { id?: string; alias: string }) {
  return mutate(PERMISSIONS.TENANCY_MANAGE, async (session) => {
    await writeOrg(session, input);
  });
}

export async function createCompany(input: { alias: string }) {
  const session = await requirePermission(PERMISSIONS.TENANCY_MANAGE);
  return writeOrg(session, { alias: input?.alias });
}

export async function saveCompanyLabelKeys(input: { orgId: string; keys: string[] }) {
  return mutate(PERMISSIONS.TENANCY_MANAGE, async (session) => {
    const orgId = await companyFor(session, input.orgId);
    const labelKeys = cleanLabelKeys(input.keys);
    const before = await db.orm.public.Organization.where({ id: orgId }).select("labelKeys").first();
    found(await db.orm.public.Organization.where({ id: orgId }).select("id").update({ labelKeys }));
    forgetCompanyLabelKeys(orgId);
    await writeAudit({
      actor: session.user.id,
      action: "org.label_keys",
      objectType: "org",
      objectId: orgId,
      before: { label_keys: before?.labelKeys ?? [] },
      after: { label_keys: labelKeys },
    });
  });
}

export async function saveTeam(input: {
  id?: string;
  alias: string;
  orgId: string;
  rpm: number;
  tpm: number;
}) {
  return mutate(PERMISSIONS.TENANCY_MANAGE, async (session) => {
      const alias = cleanAlias(input.alias);
      const id = input.id?.trim() || null;
      const orgId = await companyFor(session, input.orgId);
      const existing = id ? await db.orm.public.Team.where({ id }).first() : null;
      if (id && (!existing || !inCompany(session, existing.orgId))) throw new Error("NOT_FOUND");
      if (existing && existing.orgId !== orgId) throw new Error("ORG_LOCKED");
      await assertUniqueAlias("team", alias, id, orgId);
      const data = {
        alias,
        orgId,
        rpmLimit: cleanLimit(input.rpm, 1_000_000),
        tpmLimit: cleanLimit(input.tpm, 1_000_000_000),
      };
      const row = existing
        ? found(await db.orm.public.Team.where({ id: existing.id }).update(data))
        : await db.orm.public.Team.create(data);
      await writeAudit({
        actor: session.user.id,
        action: existing ? "team.update" : "team.create",
        objectType: "team",
        objectId: row.id,
        before: existing
          ? {
              alias: existing.alias,
              orgId: existing.orgId,
              rpmLimit: existing.rpmLimit,
              tpmLimit: existing.tpmLimit,
            }
          : undefined,
        after: data,
      });
    });
}

export async function saveProject(input: ProjectInput) {
  return mutate(PERMISSIONS.TENANCY_MANAGE, async (session) => {
      const alias = cleanAlias(input.alias);
      const id = input.id?.trim() || null;
      const orgId = await companyFor(session, input.orgId);
      const existing = id ? await db.orm.public.Project.where({ id }).first() : null;
      if (id && (!existing || !inCompany(session, existing.orgId))) throw new Error("NOT_FOUND");
      if (existing && existing.orgId !== orgId) throw new Error("ORG_LOCKED");
      const teamId = await departmentFor(input.teamId, orgId);
      const owner = cleanText(input.owner, 200);
      await assertUniqueAlias("project", alias, id, orgId);
      const data = { alias, orgId, teamId, owner };
      const row = existing
        ? await db.transaction(async (tx) => {
            const updated = found(await tx.orm.public.Project.where({ id: existing.id }).update(data));
            await tx.orm.public.VirtualKey.where({ projectId: existing.id }).updateAndCount({ teamId, orgId });
            return updated;
          })
        : await db.orm.public.Project.create(data);
      await writeAudit({
        actor: session.user.id,
        action: existing ? "project.update" : "project.create",
        objectType: "project",
        objectId: row.id,
        before: existing
          ? { alias: existing.alias, orgId: existing.orgId, teamId: existing.teamId, owner: existing.owner }
          : undefined,
        after: data,
      });
    });
}

export async function saveMember(input: MemberInput) {
  return mutate(PERMISSIONS.TENANCY_MANAGE, async (session) => {
      const name = cleanAlias(input.alias);
      const email = cleanEmail(input.email);
      const id = input.id?.trim() || null;
      const orgId = await companyFor(session, input.orgId);
      const existing = id ? await db.orm.public.Member.where({ id }).first() : null;
      if (id && (!existing || !inCompany(session, existing.orgId))) throw new Error("NOT_FOUND");
      if (existing && existing.orgId !== orgId) throw new Error("ORG_LOCKED");
      const teamId = await departmentFor(input.teamId, orgId);
      if (email) {
        const clash = await db.orm.public.Member.where((row, { fns }) =>
          fns.and(row.orgId.eq(orgId), row.email.eq(email), ...(id ? [row.id.neq(id)] : [])),
        )
          .select("id")
          .first();
        if (clash) throw new Error("MEMBER_EXISTS");
      }
      const data = {
        name,
        email,
        orgId,
        teamId,
        blocked: input.blocked === true,
        logContent: input.logContent !== false,
      };
      const row = existing
        ? await db.transaction(async (tx) => {
            const updated = found(await tx.orm.public.Member.where({ id: existing.id }).update(data));
            await tx.orm.public.VirtualKey.where({ memberId: existing.id }).updateAndCount({ teamId, orgId });
            return updated;
          })
        : await db.orm.public.Member.create(data);
      await writeAudit({
        actor: session.user.id,
        action: existing ? "member.update" : "member.create",
        objectType: "member",
        objectId: row.id,
        before: existing
          ? {
              name: existing.name,
              email: existing.email,
              teamId: existing.teamId,
              blocked: existing.blocked,
              logContent: existing.logContent,
            }
          : undefined,
        after: data,
      });
    });
}

type PauseFields = { paused: boolean; pausedUntil: Date | null };


function parseInput<T>(schema: ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  return parsed.data;
}

async function pausable(session: AuthenticatedSession, kind: TenancyKind, id: string): Promise<PauseFields> {
  if (kind === "org") {
    assertPlatform(session);
    const org = await db.orm.public.Organization.where({ id }).select("paused", "pausedUntil").first();
    if (!org) throw new Error("NOT_FOUND");
    return org;
  }
  const row =
    kind === "team"
      ? await db.orm.public.Team.where({ id }).select("orgId", "paused", "pausedUntil").first()
      : kind === "project"
        ? await db.orm.public.Project.where({ id }).select("orgId", "paused", "pausedUntil").first()
        : await db.orm.public.Member.where({ id }).select("orgId", "paused", "pausedUntil").first();
  if (!row || !inCompany(session, row.orgId)) throw new Error("NOT_FOUND");
  return row;
}

async function writePause(kind: TenancyKind, id: string, data: PauseFields): Promise<PauseFields> {
  const row =
    kind === "org"
      ? await db.orm.public.Organization.where({ id }).select("paused", "pausedUntil").update(data)
      : kind === "team"
        ? await db.orm.public.Team.where({ id }).select("paused", "pausedUntil").update(data)
        : kind === "project"
          ? await db.orm.public.Project.where({ id }).select("paused", "pausedUntil").update(data)
          : await db.orm.public.Member.where({ id }).select("paused", "pausedUntil").update(data);
  return found(row);
}

async function changePause(
  session: AuthenticatedSession,
  ref: { kind: TenancyKind; id: string },
  data: PauseFields,
): Promise<void> {
  const existing = await pausable(session, ref.kind, ref.id);
  const row = await writePause(ref.kind, ref.id, data);
  await writeAudit({
    actor: session.user.id,
    action: `${ref.kind}.${data.paused ? "pause" : "resume"}`,
    objectType: ref.kind,
    objectId: ref.id,
    before: pauseSnapshot(existing),
    after: pauseSnapshot(row),
  });
}

export async function pauseNode(raw: unknown) {
  return mutate(PERMISSIONS.TENANCY_MANAGE, async (session) => {
    const input = parseInput(pauseNodeSchema, raw);
    await changePause(session, input, { paused: true, pausedUntil: pauseEnd(input.hours, new Date()) });
  });
}

export async function resumeNode(raw: unknown) {
  return mutate(PERMISSIONS.TENANCY_MANAGE, async (session) => {
    const input = parseInput(resumeNodeSchema, raw);
    await changePause(session, input, { paused: false, pausedUntil: null });
  });
}

async function revokeKeys(where: { projectId: string } | { memberId: string }) {
  const keys = await db.orm.public.VirtualKey.where(where).select("id").all();
  const ids = keys.map((key) => key.id);
  return {
    count: ids.length,
    write: async (tx: Tx) => {
      if (!ids.length) return;
      await tx.orm.public.TempBudget.where({ entityType: "key" })
        .where((row) => row.entityId.in(ids))
        .deleteAndCount();
      await tx.orm.public.VirtualKey.where((row) => row.id.in(ids)).deleteAndCount();
    },
  };
}

function found<T>(row: T | null): T {
  if (!row) throw new Error("NOT_FOUND");
  return row;
}

async function childCount(count: Promise<{ rows: number }>): Promise<number> {
  return (await count).rows;
}

export async function deleteNode(input: { kind: TenancyKind; id: string }) {
  return mutate(PERMISSIONS.TENANCY_MANAGE, async (session) => {
      if (!isNodeKind(input.kind)) throw new Error("UNKNOWN_ENTITY_TYPE");
      const id = input.id?.trim();
      if (!id) throw new Error("MISSING_ID");
      const kind = input.kind;
      const boosts = (tx: Tx) => tx.orm.public.TempBudget.where({ entityType: kind, entityId: id }).deleteAndCount();
      if (input.kind === "org") {
        assertPlatform(session);
        const row = await db.orm.public.Organization.where({ id }).first();
        if (!row) throw new Error("NOT_FOUND");
        const children = await Promise.all([
          childCount(db.orm.public.Team.where({ orgId: id }).aggregate((aggregate) => ({ rows: aggregate.count() }))),
          childCount(db.orm.public.Project.where({ orgId: id }).aggregate((aggregate) => ({ rows: aggregate.count() }))),
          childCount(db.orm.public.Member.where({ orgId: id }).aggregate((aggregate) => ({ rows: aggregate.count() }))),
          childCount(db.orm.public.User.where({ orgId: id }).aggregate((aggregate) => ({ rows: aggregate.count() }))),
          childCount(db.orm.public.VirtualKey.where({ orgId: id }).aggregate((aggregate) => ({ rows: aggregate.count() }))),
        ]);
        if (children.some(Boolean)) throw new Error("HAS_CHILDREN");
        await db.transaction(async (tx) => {
          found(await tx.orm.public.Organization.where({ id }).select("id").delete());
          await boosts(tx);
        });
        await writeAudit({
          actor: session.user.id,
          action: "org.delete",
          objectType: "org",
          objectId: id,
          before: { alias: row.alias },
        });
        return;
      }
      if (input.kind === "team") {
        const row = await db.orm.public.Team.where({ id }).first();
        if (!row || !inCompany(session, row.orgId)) throw new Error("NOT_FOUND");
        await db.transaction(async (tx) => {
          await tx.orm.public.Project.where({ teamId: id }).updateAndCount({ teamId: null });
          await tx.orm.public.Member.where({ teamId: id }).updateAndCount({ teamId: null });
          await tx.orm.public.VirtualKey.where({ teamId: id }).updateAndCount({ teamId: null });
          found(await tx.orm.public.Team.where({ id }).select("id").delete());
          await boosts(tx);
        });
        await writeAudit({
          actor: session.user.id,
          action: "team.delete",
          objectType: "team",
          objectId: id,
          before: { alias: row.alias, orgId: row.orgId },
        });
        return;
      }
      if (input.kind === "project") {
        const row = await db.orm.public.Project.where({ id }).first();
        if (!row || !inCompany(session, row.orgId)) throw new Error("NOT_FOUND");
        const revoked = await revokeKeys({ projectId: id });
        await db.transaction(async (tx) => {
          await revoked.write(tx);
          found(await tx.orm.public.Project.where({ id }).select("id").delete());
          await boosts(tx);
        });
        await writeAudit({
          actor: session.user.id,
          action: "project.delete",
          objectType: "project",
          objectId: id,
          before: { alias: row.alias, orgId: row.orgId, teamId: row.teamId, owner: row.owner },
          after: { revokedKeys: revoked.count },
        });
        return;
      }
      const row = await db.orm.public.Member.where({ id }).first();
      if (!row) throw new Error("NOT_FOUND");
      assertInCompany(session, row.orgId);
      const revoked = await revokeKeys({ memberId: id });
      await revokeMemberMcpLogins(id);
      await db.transaction(async (tx) => {
        await revoked.write(tx);
        found(await tx.orm.public.Member.where({ id }).select("id").delete());
        await boosts(tx);
      });
      await writeAudit({
        actor: session.user.id,
        action: "member.delete",
        objectType: "member",
        objectId: id,
        before: { name: row.name, email: row.email, orgId: row.orgId, teamId: row.teamId },
        after: { revokedKeys: revoked.count },
      });
    });
}
