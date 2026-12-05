import "server-only";

import db from "@/lib/db/prisma";
import { canManage, grantActor } from "@/lib/auth/grants";
import { requirePermission } from "@/lib/auth/guards";
import { effectivePermissions, PERMISSIONS } from "@/lib/auth/permissions";
import { assertPlatform, inCompany, keyVisibleTo } from "@/lib/auth/scope";
import { writeAudit } from "@/lib/audit";
import { forecastBudget, spendWindow } from "@/lib/usage/forecast";
import { resolveKeyTenancy } from "@/lib/gateway/access/key-tenancy";
import { parseBudgetDurationMs, periodElapsed } from "@/lib/gateway/billing/period";
import { patchEnterprise } from "@/lib/settings/enterprise";
import {
  budgetAmount,
  budgetMode,
  budgetPeriod,
  capConflict,
  MAX_BOOST_HOURS,
  overrunPercent,
  parseBudgetMode,
} from "@/lib/utils/budget";
import { money } from "@/lib/utils/money";
import type { AuthenticatedSession } from "@/types/auth";
import type { SpendHolder } from "@/types/billing";
import type {
  BoostInput,
  BudgetDetail,
  BudgetInput,
  BudgetKind,
  BudgetMode,
  BudgetRef,
  BudgetResult,
  BudgetView,
  CapLink,
  HolderRecord,
  SpendScope,
} from "@/types/structure";
import type { KeyBudgetUsage } from "@/types/logs";

const BUDGET_KINDS: readonly string[] = ["org", "team", "project", "member", "user", "key"];
const PLATFORM_BUDGETS: readonly BudgetKind[] = ["org", "user"];

export const HOLDER_FIELDS = [
  "id",
  "spend",
  "maxBudget",
  "budgetDuration",
  "budgetMode",
  "budgetOverrunPct",
  "spendResetAt",
  "createdAt",
] as const;

function isBudgetKind(value: unknown): value is BudgetKind {
  return typeof value === "string" && BUDGET_KINDS.includes(value);
}

export function budgetView(
  row: SpendHolder,
  boosts: { id: string; amount: number; until: Date }[],
  now: Date,
): BudgetView {
  const spend = money(row.spend);
  const maxBudget = money(row.maxBudget);
  const boost = boosts.reduce((sum, item) => sum + item.amount, 0);
  const window = spendWindow(row, now);
  const forecast = forecastBudget(
    spend,
    maxBudget > 0 ? maxBudget + boost : 0,
    window.elapsedDays,
    window.remainingDays,
  );
  const windowMs = parseBudgetDurationMs(row.budgetDuration);
  const mode = budgetMode(row.budgetMode);
  return {
    maxBudget,
    spend,
    budgetDuration: row.budgetDuration,
    budgetMode: mode,
    overrunPct: mode === "soft" ? row.budgetOverrunPct : null,
    boost,
    boosts: boosts.map((item) => ({
      id: item.id,
      amount: item.amount,
      until: item.until.toISOString(),
    })),
    resetsAt:
      windowMs == null
        ? null
        : new Date((row.spendResetAt ?? row.createdAt).getTime() + windowMs).toISOString(),
    projectedMonth: forecast.projectedMonth,
    daysToExhaust: forecast.daysToExhaust,
    pctUsed: forecast.pctUsed,
  };
}

async function activeBoosts(kind: BudgetKind, id: string, now: Date) {
  const rows = await db.orm.public.TempBudget.where({ entityType: kind, entityId: id })
    .where((boost) => boost.until.gt(now))
    .orderBy((boost) => boost.until.asc())
    .all();
  return rows.map((row) => ({ id: row.id, amount: money(row.amount), until: row.until }));
}

export async function keyBudgetUsage(scope: SpendScope, keyId: string, now = new Date()): Promise<KeyBudgetUsage | null> {
  if (!keyId) return null;
  const row = await db.orm.public.VirtualKey.where({
    id: keyId,
    ...(scope.orgId ? { orgId: scope.orgId } : {}),
    ...(scope.userId ? { userId: scope.userId } : {}),
  })
    .select(...HOLDER_FIELDS, "keyAlias", "prefix")
    .first();
  if (!row) return null;
  const budget = budgetView(row, await activeBoosts("key", row.id, now), now);
  const elapsed = periodElapsed(row.budgetDuration, row.spendResetAt, now, row.createdAt);
  return {
    keyId: row.id,
    label: row.keyAlias || row.prefix,
    spend: elapsed ? 0 : budget.spend,
    maxBudget: budget.maxBudget,
    boost: budget.boost,
    budgetDuration: budget.budgetDuration,
    resetsAt: elapsed ? null : budget.resetsAt,
  };
}

async function holderRecord(
  session: AuthenticatedSession,
  kind: BudgetKind,
  id: string,
): Promise<HolderRecord | null> {
  const record = await loadHolderRecord(session, kind, id);
  return record && inCompany(session, record.orgId) ? record : null;
}

async function loadHolderRecord(
  session: AuthenticatedSession,
  kind: BudgetKind,
  id: string,
): Promise<HolderRecord | null> {
  if (kind === "org") {
    const row = await db.orm.public.Organization.where({ id }).first();
    return row ? { alias: row.alias, row, orgId: row.id, links: [] } : null;
  }
  if (kind === "team") {
    const row = await db.orm.public.Team.where({ id }).first();
    return row
      ? { alias: row.alias, row, orgId: row.orgId, links: [{ kind: "org", id: row.orgId }] }
      : null;
  }
  if (kind === "project") {
    const row = await db.orm.public.Project.where({ id }).first();
    return row
      ? {
          alias: row.alias,
          row,
          orgId: row.orgId,
          links: [
            { kind: "team", id: row.teamId },
            { kind: "org", id: row.orgId },
          ],
        }
      : null;
  }
  if (kind === "member") {
    const row = await db.orm.public.Member.where({ id }).first();
    return row
      ? {
          alias: row.name,
          row,
          orgId: row.orgId,
          links: [
            { kind: "team", id: row.teamId },
            { kind: "org", id: row.orgId },
          ],
        }
      : null;
  }
  if (kind === "user") {
    const row = await db.orm.public.User.where({ id })
      .select(...HOLDER_FIELDS, "username", "orgId")
      .first();
    return row
      ? { alias: row.username, row, orgId: row.orgId, links: [{ kind: "org", id: row.orgId }] }
      : null;
  }
  const row = await db.orm.public.VirtualKey.where({ id }).first();
  if (!row || !keyVisibleTo(session, row)) return null;
  const { tenancy } = await resolveKeyTenancy(row);
  return {
    alias: row.keyAlias || row.prefix,
    row,
    orgId: row.orgId,
    links: [
      { kind: "user", id: tenancy.userId },
      { kind: "member", id: tenancy.memberId },
      { kind: "project", id: tenancy.projectId },
      { kind: "team", id: tenancy.teamId },
      { kind: "org", id: tenancy.orgId },
    ],
  };
}

async function capLink(
  session: AuthenticatedSession,
  kind: BudgetKind,
  id: string | null,
  now: Date,
): Promise<CapLink | null> {
  if (!id) return null;
  const found = await holderRecord(session, kind, id);
  if (!found) return null;
  const boosts = await activeBoosts(kind, id, now);
  return {
    kind,
    id,
    alias: found.alias,
    cap: money(found.row.maxBudget),
    boost: boosts.reduce((sum, item) => sum + item.amount, 0),
    spend: money(found.row.spend),
  };
}

async function ancestorsOf(
  session: AuthenticatedSession,
  record: HolderRecord,
  now: Date,
): Promise<CapLink[]> {
  const links = await Promise.all(record.links.map((link) => capLink(session, link.kind, link.id, now)));
  return links.filter((link): link is CapLink => link !== null);
}

async function budgetResult(
  session: AuthenticatedSession,
  kind: BudgetKind,
  id: string,
): Promise<BudgetResult> {
  const now = new Date();
  const record = await holderRecord(session, kind, id);
  if (!record) throw new Error("NOT_FOUND");
  return { kind, id, budget: budgetView(record.row, await activeBoosts(kind, id, now), now) };
}

type BudgetWrite = {
  maxBudget: number;
  budgetDuration: string;
  budgetMode: BudgetMode;
  budgetOverrunPct: number | null;
  spendResetAt?: Date;
};

function updateHolder(kind: BudgetKind, id: string, data: BudgetWrite) {
  const values = { ...data, maxBudget: String(data.maxBudget) };
  switch (kind) {
    case "org":
      return db.orm.public.Organization.where({ id }).select("id").update(values);
    case "team":
      return db.orm.public.Team.where({ id }).select("id").update(values);
    case "project":
      return db.orm.public.Project.where({ id }).select("id").update(values);
    case "member":
      return db.orm.public.Member.where({ id }).select("id").update(values);
    case "user":
      return db.orm.public.User.where({ id }).select("id").update(values);
    default:
      return db.orm.public.VirtualKey.where({ id }).select("id").update(values);
  }
}

async function writeBudget(kind: BudgetKind, id: string, data: BudgetWrite) {
  if (!(await updateHolder(kind, id, data))) throw new Error("NOT_FOUND");
}

function assertBudgetScope(session: AuthenticatedSession, kind: BudgetKind) {
  if (PLATFORM_BUDGETS.includes(kind)) assertPlatform(session);
}

async function assertHolderManageable(session: AuthenticatedSession, kind: BudgetKind, id: string) {
  if (kind !== "user" || session.isOwner) return;
  const target = await db.orm.public.User.where({ id })
    .select("id", "isOwner", "orgId")
    .include("role", (role) => role.select("permissions"))
    .first();
  if (!target) throw new Error("NOT_FOUND");
  const permissions = effectivePermissions({
    isOwner: target.isOwner,
    rolePermissions: target.role?.permissions ?? [],
    orgId: target.orgId,
  });
  if (target.id === session.user.id || target.isOwner || !canManage(grantActor(session), permissions)) {
    throw new Error("FORBIDDEN");
  }
}

export async function loadBudget(input: BudgetRef): Promise<BudgetDetail> {
  const session = await requirePermission(PERMISSIONS.BUDGETS_MANAGE);
  if (!isBudgetKind(input.kind)) throw new Error("UNKNOWN_ENTITY_TYPE");
  assertBudgetScope(session, input.kind);
  const id = input.id?.trim();
  if (!id) throw new Error("MISSING_ID");
  const record = await holderRecord(session, input.kind, id);
  if (!record) throw new Error("NOT_FOUND");
  await assertHolderManageable(session, input.kind, id);
  const now = new Date();
  const [boosts, ancestors] = await Promise.all([
    activeBoosts(input.kind, id, now),
    ancestorsOf(session, record, now),
  ]);
  return { kind: input.kind, id, budget: budgetView(record.row, boosts, now), ancestors };
}

export async function setBudget(input: BudgetInput) {
  const session = await requirePermission(PERMISSIONS.BUDGETS_MANAGE);
  if (!isBudgetKind(input.kind)) throw new Error("UNKNOWN_ENTITY_TYPE");
  assertBudgetScope(session, input.kind);
  const id = input.id?.trim();
  if (!id) throw new Error("MISSING_ID");
  const maxBudget = budgetAmount(input.maxBudget);
  const budgetDuration = budgetPeriod(String(input.budgetDuration ?? ""));
  if (maxBudget == null || budgetDuration == null) throw new Error("VALIDATION");
  const now = new Date();
  const record = await holderRecord(session, input.kind, id);
  if (!record) throw new Error("NOT_FOUND");
  const mode = input.budgetMode === undefined ? budgetMode(record.row.budgetMode) : parseBudgetMode(input.budgetMode);
  const overrun = input.overrunPct === undefined ? record.row.budgetOverrunPct : overrunPercent(input.overrunPct);
  if (mode === null || overrun === undefined) throw new Error("VALIDATION");
  const budgetOverrunPct = mode === "soft" ? overrun : null;
  await assertHolderManageable(session, input.kind, id);
  if (capConflict(maxBudget, await ancestorsOf(session, record, now))) {
    throw new Error("BUDGET_EXCEEDS_PARENT");
  }
  const periodChanged = budgetDuration !== record.row.budgetDuration;
  await writeBudget(input.kind, id, {
    maxBudget,
    budgetDuration,
    budgetMode: mode,
    budgetOverrunPct,
    ...(periodChanged ? { spendResetAt: now } : {}),
  });
  await writeAudit({
    actor: session.user.id,
    action: "budget.update",
    objectType: input.kind,
    objectId: id,
    before: {
      maxBudget: money(record.row.maxBudget),
      budgetDuration: record.row.budgetDuration,
      budgetMode: budgetMode(record.row.budgetMode),
      overrunPct: record.row.budgetOverrunPct,
    },
    after: { maxBudget, budgetDuration, budgetMode: mode, overrunPct: budgetOverrunPct },
  });
  return budgetResult(session, input.kind, id);
}

export async function addBoost(input: BoostInput) {
  const session = await requirePermission(PERMISSIONS.BUDGETS_MANAGE);
  if (!isBudgetKind(input.kind)) throw new Error("UNKNOWN_ENTITY_TYPE");
  assertBudgetScope(session, input.kind);
  const id = input.id?.trim();
  if (!id) throw new Error("MISSING_ID");
  const amount = budgetAmount(input.amount);
  const hours = Number(input.hours);
  if (!amount || !Number.isInteger(hours) || hours < 1 || hours > MAX_BOOST_HOURS) {
    throw new Error("VALIDATION");
  }
  const record = await holderRecord(session, input.kind, id);
  if (!record) throw new Error("NOT_FOUND");
  await assertHolderManageable(session, input.kind, id);
  if (!(money(record.row.maxBudget) > 0)) throw new Error("BUDGET_NOT_CAPPED");
  const until = new Date(Date.now() + hours * 3_600_000);
  await db.orm.public.TempBudget.create({ entityType: input.kind, entityId: id, amount: String(amount), until });
  await writeAudit({
    actor: session.user.id,
    action: "budget.temp",
    objectType: input.kind,
    objectId: id,
    after: { amount, hours },
  });
  return budgetResult(session, input.kind, id);
}

export async function removeBoost(boostId: string, kind?: BudgetKind, holderId?: string) {
  const session = await requirePermission(PERMISSIONS.BUDGETS_MANAGE);
  if (!boostId) throw new Error("MISSING_ID");
  const boost = await db.orm.public.TempBudget.where({ id: boostId }).first();
  if (
    !boost ||
    !isBudgetKind(boost.entityType) ||
    (kind && boost.entityType !== kind) ||
    (holderId !== undefined && boost.entityId !== holderId)
  ) {
    throw new Error("NOT_FOUND");
  }
  assertBudgetScope(session, boost.entityType);
  if (!(await holderRecord(session, boost.entityType, boost.entityId))) {
    throw new Error("NOT_FOUND");
  }
  await assertHolderManageable(session, boost.entityType, boost.entityId);
  if (!(await db.orm.public.TempBudget.where({ id: boost.id }).delete())) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "budget.temp.remove",
    objectType: boost.entityType,
    objectId: boost.entityId,
    before: { amount: money(boost.amount), until: boost.until.toISOString() },
  });
  return budgetResult(session, boost.entityType, boost.entityId);
}

export async function saveBudgetAlerts(thresholds: number[]) {
  const session = await requirePermission(PERMISSIONS.BUDGETS_MANAGE);
  assertPlatform(session);
  const cleaned = [
    ...new Set(
      (Array.isArray(thresholds) ? thresholds : [])
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 0 && n <= 100),
    ),
  ].sort((a, b) => a - b);
  const budget_alert_thresholds = cleaned.length ? cleaned : [50, 80, 100];
  await patchEnterprise({ budget_alert_thresholds });
  await writeAudit({
    actor: session.user.id,
    action: "budget.alerts",
    objectType: "enterprise",
    objectId: "enterprise",
    after: { budget_alert_thresholds },
  });
  return { thresholds: budget_alert_thresholds };
}
