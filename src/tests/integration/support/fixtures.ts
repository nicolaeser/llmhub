import db from "@/lib/db/prisma";
import { containsPattern, prefixPattern } from "@/lib/db/like";
import { digest } from "@/lib/crypto";
import { effectivePermissions } from "@/lib/auth/permissions";
import type { Row } from "@/lib/db/types";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import { createUser, uniqueName } from "./database";

export function sessionOf(
  user: Row<"User">,
  options: { owner?: boolean; permissions?: readonly Permission[]; sessionId?: string } = {},
): AuthenticatedSession {
  const isOwner = options.owner ?? user.isOwner;
  return {
    error: false,
    sessionId: options.sessionId ?? uniqueName("session"),
    user,
    isOwner,
    role: null,
    permissions: effectivePermissions({ isOwner, rolePermissions: options.permissions ?? [], orgId: user.orgId }),
    secondFactor: "TOTP",
    ipAddress: null,
    userAgent: null,
  };
}

type KeyInput = {
  userId?: string | null;
  orgId?: string | null;
  teamId?: string | null;
  projectId?: string | null;
  memberId?: string | null;
};

export class TestData {
  private readonly orgIds: string[] = [];
  private readonly userIds: string[] = [];
  private readonly attemptKeys: string[] = [];
  private readonly signInEmails: string[] = [];

  async org(data: { maxBudget?: number; budgetMode?: string; budgetOverrunPct?: number | null } = {}) {
    const { maxBudget, ...rest } = data;
    const org = await db.orm.public.Organization.create({
      alias: uniqueName("org"),
      ...rest,
      ...(maxBudget === undefined ? {} : { maxBudget: String(maxBudget) }),
    });
    this.orgIds.push(org.id);
    return org;
  }

  team(orgId: string, data: { maxBudget?: number } = {}) {
    return db.orm.public.Team.create({ alias: uniqueName("team"), orgId, ...decimalBudget(data.maxBudget) });
  }

  project(orgId: string, teamId: string | null = null, data: { maxBudget?: number } = {}) {
    return db.orm.public.Project.create({ alias: uniqueName("project"), orgId, teamId, ...decimalBudget(data.maxBudget) });
  }

  member(orgId: string, teamId: string | null = null, data: { maxBudget?: number; blocked?: boolean } = {}) {
    const { maxBudget, ...rest } = data;
    return db.orm.public.Member.create({ name: uniqueName("member"), orgId, teamId, ...rest, ...decimalBudget(maxBudget) });
  }

  async user(input: { orgId?: string; isOwner?: boolean } = {}) {
    const user = await createUser(input);
    this.userIds.push(user.id);
    return user;
  }

  async key(input: KeyInput & { maxBudget?: number } = {}) {
    const { maxBudget, ...rest } = input;
    const hash = uniqueName("hash");
    return db.orm.public.VirtualKey.create({
      ...rest,
      ...decimalBudget(maxBudget),
      hash,
      prefix: hash.slice(-8),
      keyAlias: uniqueName("key"),
    });
  }

  ownUser(id: string) {
    this.userIds.push(id);
  }

  ownAttempts(...keys: string[]) {
    this.attemptKeys.push(...keys);
  }

  ownSignInAttempts(...emails: string[]) {
    this.signInEmails.push(...emails);
  }

  async cleanup() {
    const orgIds = this.orgIds;
    const userIds = this.userIds;
    const [teams, projects, members] = orgIds.length
      ? await Promise.all([
          db.orm.public.Team.select("id")
            .where((row) => row.orgId.in(orgIds))
            .all(),
          db.orm.public.Project.select("id")
            .where((row) => row.orgId.in(orgIds))
            .all(),
          db.orm.public.Member.select("id")
            .where((row) => row.orgId.in(orgIds))
            .all(),
        ])
      : [[], [], []];
    const projectIds = projects.map((row) => row.id);
    const memberIds = members.map((row) => row.id);
    const keys = await db.orm.public.VirtualKey.select("id")
      .where((row, { fns }) =>
        fns.or(
          ...(orgIds.length ? [row.orgId.in(orgIds)] : []),
          ...(userIds.length ? [row.userId.in(userIds)] : []),
          ...(projectIds.length ? [row.projectId.in(projectIds)] : []),
          ...(memberIds.length ? [row.memberId.in(memberIds)] : []),
          row.id.isNull(),
        ),
      )
      .all();
    const keyIds = keys.map((row) => row.id);
    const users = await db.orm.public.User.select("id", "email")
      .where((row, { fns }) =>
        fns.or(...(userIds.length ? [row.id.in(userIds)] : []), ...(orgIds.length ? [row.orgId.in(orgIds)] : []), row.id.isNull()),
      )
      .all();
    const accountKeys = [...this.signInEmails, ...users.map((row) => row.email)].map((email) => `login:${digest(email)}`);
    const entityIds = [...orgIds, ...userIds, ...teams.map((row) => row.id), ...projectIds, ...memberIds, ...keyIds];
    if (entityIds.length) {
      await db.orm.public.TempBudget.where((row) => row.entityId.in(entityIds)).deleteAndCount();
      await db.orm.public.BudgetHold.where((row) => row.entityId.in(entityIds)).deleteAndCount();
    }
    if (orgIds.length) await db.orm.public.UsageReport.where((row) => row.orgId.in(orgIds)).deleteAndCount();
    if (keyIds.length) await db.orm.public.VirtualKey.where((row) => row.id.in(keyIds)).deleteAndCount();
    await db.orm.public.GatewayAuditLog.where((row, { fns }) =>
      fns.or(...(userIds.length ? [row.actor.in(userIds)] : []), ...(entityIds.length ? [row.objectId.in(entityIds)] : []), row.id.isNull()),
    ).deleteAndCount();
    await db.orm.public.LoginAttempt.where((row, { fns }) =>
      fns.or(
        ...(this.attemptKeys.length ? [row.key.in(this.attemptKeys)] : []),
        ...users.map((user) => row.key.like(containsPattern(user.id))),
        ...accountKeys.map((key) => row.key.like(prefixPattern(key))),
        row.key.isNull(),
      ),
    ).deleteAndCount();
    if (orgIds.length) {
      await db.orm.public.Member.where((row) => row.orgId.in(orgIds)).deleteAndCount();
      await db.orm.public.Project.where((row) => row.orgId.in(orgIds)).deleteAndCount();
      await db.orm.public.Team.where((row) => row.orgId.in(orgIds)).deleteAndCount();
    }
    await db.orm.public.User.where((row, { fns }) =>
      fns.or(...(userIds.length ? [row.id.in(userIds)] : []), ...(orgIds.length ? [row.orgId.in(orgIds)] : []), row.id.isNull()),
    ).deleteAndCount();
    if (orgIds.length) await db.orm.public.Organization.where((row) => row.id.in(orgIds)).deleteAndCount();
  }
}

function decimalBudget(maxBudget: number | undefined): { maxBudget?: string } {
  return maxBudget === undefined ? {} : { maxBudget: String(maxBudget) };
}

export async function preserveSetting(key: string): Promise<() => Promise<void>> {
  const row = await db.orm.public.Setting.where({ key }).first();
  return async () => {
    if (row) {
      await db.orm.public.Setting.upsert({ create: { key, value: row.value }, update: { value: row.value }, conflictOn: { key } });
    } else {
      await db.orm.public.Setting.where({ key }).deleteAndCount();
    }
  };
}
