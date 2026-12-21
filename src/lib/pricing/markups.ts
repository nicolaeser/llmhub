import "server-only";

import db, { SERIALIZABLE } from "@/lib/db/prisma";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { writeAudit } from "@/lib/audit";
import { markupColumns, markupRuleOf } from "@/lib/gateway/billing/markup-policy";
import { marginTotals } from "@/lib/usage/usage-totals";
import { markupSchema } from "@/schemas/pricing";
import type { Row } from "@/lib/db/types";
import type { MarkupScope, MarkupView } from "@/types/pricing";

const MARGIN_WINDOW_DAYS = 30;

const MARKUP_FIELDS = ["id", "orgId", "teamId", "projectId", "model", "percent", "note", "updatedAt"] as const;

type MarkupRow = Pick<Row<"PriceMarkup">, (typeof MARKUP_FIELDS)[number]>;

function toMarkupView(row: MarkupRow): MarkupView {
  return { ...markupRuleOf(row), note: row.note, updatedAt: row.updatedAt.toISOString() };
}

function auditState(row: MarkupRow) {
  const view = toMarkupView(row);
  return { scope: view.scope, targetId: view.targetId, model: view.model, percent: view.percent, note: view.note };
}

async function targetExists(scope: MarkupScope, id: string): Promise<boolean> {
  switch (scope) {
    case "all":
      return true;
    case "org":
      return Boolean(await db.orm.public.Organization.select("id").where({ id }).first());
    case "team":
      return Boolean(await db.orm.public.Team.select("id").where({ id }).first());
    case "project":
      return Boolean(await db.orm.public.Project.select("id").where({ id }).first());
  }
}

export async function loadMarkups() {
  const session = await requirePlatformPermission(PERMISSIONS.PRICING_READ);
  const [markups, orgs, teams, projects, groups, totals] = await Promise.all([
    db.orm.public.PriceMarkup.select(...MARKUP_FIELDS)
      .orderBy((markup) => markup.createdAt.asc())
      .all(),
    db.orm.public.Organization.select("id", "alias")
      .orderBy((org) => org.alias.asc())
      .all(),
    db.orm.public.Team.select("id", "alias", "orgId")
      .orderBy((team) => team.alias.asc())
      .all(),
    db.orm.public.Project.select("id", "alias", "orgId", "teamId")
      .orderBy((project) => project.alias.asc())
      .all(),
    db.orm.public.ModelGroup.select("alias")
      .orderBy((group) => group.alias.asc())
      .all(),
    marginTotals(MARGIN_WINDOW_DAYS),
  ]);
  return {
    markups: markups.map(toMarkupView),
    orgs,
    teams: teams.map((row) => ({ id: row.id, alias: row.alias, orgId: row.orgId ?? "" })),
    projects: projects.map((row) => ({
      id: row.id,
      alias: row.alias,
      orgId: row.orgId ?? "",
      teamId: row.teamId ?? "",
    })),
    models: groups.map((group) => group.alias),
    totals,
    windowDays: MARGIN_WINDOW_DAYS,
    canManage: hasPerm(session.permissions, PERMISSIONS.PRICING_MANAGE),
  };
}

export async function saveMarkup(raw: unknown) {
  const session = await requirePlatformPermission(PERMISSIONS.PRICING_MANAGE);
  const parsed = markupSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const input = parsed.data;
  if (!(await targetExists(input.scope, input.targetId))) throw new Error("MARKUP_TARGET_NOT_FOUND");
  const columns = markupColumns(input.scope, input.targetId);
  const data = { ...columns, model: input.model, percent: String(input.percent), note: input.note };
  const result = await db.transaction(async (tx) => {
    const markups = tx.orm.public.PriceMarkup.select(...MARKUP_FIELDS);
    const before = input.id ? await markups.where({ id: input.id }).first() : null;
    if (input.id && !before) throw new Error("NOT_FOUND");
    const taken = await tx.orm.public.PriceMarkup.select("id")
      .where({ ...columns, model: input.model })
      .where((markup, { fns }) => (input.id ? markup.id.neq(input.id) : fns.and()))
      .first();
    if (taken) throw new Error("MARKUP_EXISTS");
    const row = input.id ? await markups.where({ id: input.id }).update(data) : await markups.create(data);
    if (!row) throw new Error("NOT_FOUND");
    return { before, row };
  }, SERIALIZABLE);
  await writeAudit({
    actor: session.user.id,
    action: result.before ? "markup.update" : "markup.create",
    objectType: "markup",
    objectId: result.row.id,
    before: result.before ? auditState(result.before) : undefined,
    after: auditState(result.row),
  });
  return { markup: toMarkupView(result.row) };
}

export async function deleteMarkup(id: string) {
  const session = await requirePlatformPermission(PERMISSIONS.PRICING_MANAGE);
  if (!id) throw new Error("MISSING_ID");
  const existing = await db.orm.public.PriceMarkup.select(...MARKUP_FIELDS)
    .where({ id })
    .first();
  if (!existing) throw new Error("NOT_FOUND");
  if (!(await db.orm.public.PriceMarkup.where({ id }).delete())) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "markup.delete",
    objectType: "markup",
    objectId: existing.id,
    before: auditState(existing),
  });
  return { id: existing.id };
}
