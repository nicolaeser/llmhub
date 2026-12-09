import "server-only";
import { z } from "zod";
import { notFound } from "@/lib/management/http";
import { serializeMarkup } from "@/lib/management/serialize";
import { deleteMarkup, loadMarkups, saveMarkup } from "@/lib/pricing/markups";
import { saveBudgetAlerts } from "@/lib/tenancy/budgets";
import { confirmField, defineTool, idField, listSummary, pageFields, paginate, type SystemTool } from "@/lib/mcp/system/tool-kit";
import { budgetAlertsSchema, markupCreateSchema, markupUpdateSchema } from "@/schemas/management";

const markupId = idField("Markup");

async function markupById(id: string) {
  const markup = (await loadMarkups()).markups.find((row) => row.id === id);
  if (!markup) throw notFound("markup");
  return markup;
}

export const markupsListTool = defineTool({
  name: "catalog_list_markups",
  area: "catalog",
  title: "List price markups",
  description:
    "Price markups on top of model prices: scope (all, org, team, project), target, optional model, percent (negative for a discount), and note.",
  input: z.strictObject({ ...pageFields }),
  permissions: ["pricing:read"],
  platformOnly: true,
  readOnly: true,
  idempotent: true,
  async run(args) {
    const { markups } = await loadMarkups();
    const page = paginate(markups.map(serializeMarkup), args);
    return { summary: listSummary("markups", page), data: page };
  },
});

export const markupCreateTool = defineTool({
  name: "manage_create_markup",
  area: "manage",
  title: "Create a price markup",
  description:
    "Adds a percentage markup (negative for a discount) to the price callers are charged: scope all for everyone, or org, team, or project with target_id, optionally only for one model.",
  input: markupCreateSchema,
  permissions: ["pricing:manage"],
  platformOnly: true,
  readOnly: false,
  async run(body) {
    const { markup } = await saveMarkup({
      scope: body.scope,
      targetId: body.target_id ?? "",
      model: body.model ?? "",
      percent: body.percent,
      note: body.note,
    });
    const data = serializeMarkup(markup);
    return { summary: `Created a ${data.percent}% markup for ${data.scope}.`, data };
  },
});

export const markupUpdateTool = defineTool({
  name: "manage_update_markup",
  area: "manage",
  title: "Update a price markup",
  description: "Changes the fields you pass on a markup; omitted fields keep their value. Changing scope needs the matching target_id.",
  input: z.strictObject({ id: markupId, ...markupUpdateSchema.shape }),
  permissions: ["pricing:manage"],
  platformOnly: true,
  readOnly: false,
  idempotent: true,
  async run(body) {
    const existing = await markupById(body.id);
    const scope = body.scope ?? existing.scope;
    const { markup } = await saveMarkup({
      id: existing.id,
      scope,
      targetId: body.target_id === undefined && scope === existing.scope ? existing.targetId : (body.target_id ?? ""),
      model: body.model === undefined ? existing.model : (body.model ?? ""),
      percent: body.percent ?? existing.percent,
      note: body.note ?? existing.note,
    });
    const data = serializeMarkup(markup);
    return { summary: `Markup ${data.id} is now ${data.percent}%.`, data };
  },
});

export const markupDeleteTool = defineTool({
  name: "manage_delete_markup",
  area: "manage",
  title: "Delete a price markup",
  description: "Removes a markup. Later requests are charged without it. This cannot be undone.",
  input: z.strictObject({ id: markupId, confirm: confirmField }),
  permissions: ["pricing:manage"],
  platformOnly: true,
  readOnly: false,
  destructive: true,
  idempotent: true,
  async run(args) {
    await deleteMarkup(args.id);
    return { summary: `Deleted markup ${args.id}.`, data: { object: "markup", id: args.id, deleted: true } };
  },
});

export const budgetAlertsTool = defineTool({
  name: "manage_set_budget_alerts",
  area: "manage",
  title: "Set budget alert thresholds",
  description:
    "Sets the platform-wide budget alert thresholds in percent of a budget (1 to 100, up to 10 values). usage_list_budgets shows the current ones.",
  input: budgetAlertsSchema,
  permissions: ["budgets:manage"],
  platformOnly: true,
  readOnly: false,
  idempotent: true,
  async run(body) {
    const saved = await saveBudgetAlerts(body.thresholds);
    return {
      summary: `Budget alerts fire at ${saved.thresholds.join(", ")} percent.`,
      data: { object: "budget_alerts", thresholds: saved.thresholds },
    };
  },
});

export const PRICING_TOOLS: readonly SystemTool[] = [markupsListTool, markupCreateTool, markupUpdateTool, markupDeleteTool, budgetAlertsTool];
