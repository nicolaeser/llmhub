import "server-only";

import db from "@/lib/db/prisma";
import { isForeignKeyViolation, isUniqueViolation } from "@/lib/db/errors";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { companyOf } from "@/lib/auth/scope";
import { writeAudit } from "@/lib/audit";
import { loadModelPolicies } from "@/lib/gateway/access/model-access";
import { hasRules, templateRulesOf } from "@/lib/gateway/access/model-policy";
import { createTemplateSchema, updateTemplateSchema } from "@/schemas/model-templates";
import type { ZodType } from "zod";
import type { AuthenticatedSession } from "@/types/auth";
import type { ModelTemplateView, TemplateRules } from "@/types/model-templates";

function templateRows() {
  return db.orm.public.ModelTemplate.select(
    "id",
    "models",
    "patterns",
    "providerIds",
    "regions",
    "zdrOnly",
    "noTrainingOnly",
    "maxRetentionDays",
    "name",
    "description",
  ).include("keys", (keys) => keys.count());
}

async function loadTemplate(id: string) {
  const row = await templateRows().where({ id }).first();
  if (!row) throw new Error("NOT_FOUND");
  return row;
}

function toTemplateView(
  row: Parameters<typeof templateRulesOf>[0] & {
    id: string;
    name: string;
    description: string;
    keys: number;
  },
): ModelTemplateView {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    keyCount: row.keys,
    ...templateRulesOf(row),
  };
}

function parseTemplate<T extends TemplateRules>(schema: ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const input = parsed.data;
  if (!input.models.length && !hasRules(input)) throw new Error("TEMPLATE_EMPTY");
  return {
    ...input,
    models: [...new Set(input.models)],
    patterns: [...new Set(input.patterns)],
    providerIds: [...new Set(input.providerIds)],
    regions: [...new Set(input.regions)],
  };
}

async function assertProviders(ids: string[], stored: readonly string[] = []) {
  const added = ids.filter((id) => !stored.includes(id));
  if (!added.length) return;
  const found = await db.orm.public.ProviderConnection.where((provider) => provider.id.in(added))
    .select("id")
    .all();
  if (found.length !== added.length) throw new Error("NOT_FOUND");
}

function templateData(input: TemplateRules & { name: string; description: string }) {
  return {
    name: input.name,
    description: input.description,
    models: input.models,
    patterns: input.patterns,
    providerIds: input.providerIds,
    regions: input.regions,
    zdrOnly: input.zdrOnly,
    noTrainingOnly: input.noTrainingOnly,
    maxRetentionDays: input.maxRetentionDays,
  };
}

async function saveTemplate<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (isUniqueViolation(error)) throw new Error("NAME_EXISTS", { cause: error });
    throw error;
  }
}

export function readsTemplates(session: AuthenticatedSession): boolean {
  return hasPerm(session.permissions, PERMISSIONS.MODELS_READ) && !companyOf(session);
}

export async function loadTemplates() {
  const session = await requirePlatformPermission(PERMISSIONS.MODELS_READ);
  const [templates, policies, providers] = await Promise.all([
    templateRows()
      .orderBy((template) => template.name.asc())
      .all(),
    loadModelPolicies(),
    db.orm.public.ProviderConnection.select("id", "name", "kind")
      .orderBy((provider) => provider.name.asc())
      .all(),
  ]);
  return {
    templates: templates.map(toTemplateView),
    policies,
    providers,
    canManage: hasPerm(session.permissions, PERMISSIONS.MODELS_MANAGE),
  };
}

export async function createTemplate(raw: unknown) {
  const session = await requirePlatformPermission(PERMISSIONS.MODELS_MANAGE);
  const input = parseTemplate(createTemplateSchema, raw);
  await assertProviders(input.providerIds);
  const created = await saveTemplate(() => db.orm.public.ModelTemplate.select("id").create(templateData(input)));
  const row = await loadTemplate(created.id);
  await writeAudit({
    actor: session.user.id,
    action: "template.create",
    objectType: "template",
    objectId: row.id,
    after: templateData(input),
  });
  return { template: toTemplateView(row) };
}

export async function updateTemplate(raw: unknown) {
  const session = await requirePlatformPermission(PERMISSIONS.MODELS_MANAGE);
  const input = parseTemplate(updateTemplateSchema, raw);
  const existing = await loadTemplate(input.id);
  await assertProviders(input.providerIds, templateRulesOf(existing).providerIds);
  const updated = await saveTemplate(() => db.orm.public.ModelTemplate.where({ id: input.id }).select("id").update(templateData(input)));
  if (!updated) throw new Error("NOT_FOUND");
  const row = await loadTemplate(input.id);
  await writeAudit({
    actor: session.user.id,
    action: "template.update",
    objectType: "template",
    objectId: row.id,
    before: { name: existing.name, description: existing.description, ...templateRulesOf(existing) },
    after: templateData(input),
  });
  return { template: toTemplateView(row) };
}

export async function deleteTemplate(id: string) {
  const session = await requirePlatformPermission(PERMISSIONS.MODELS_MANAGE);
  if (!id) throw new Error("MISSING_ID");
  const existing = await templateRows().where({ id }).first();
  if (!existing) throw new Error("NOT_FOUND");
  if (existing.keys > 0) throw new Error("TEMPLATE_IN_USE");
  try {
    const deleted = await db.orm.public.ModelTemplate.where({ id }).delete();
    if (!deleted) throw new Error("NOT_FOUND");
  } catch (error) {
    if (isForeignKeyViolation(error)) throw new Error("TEMPLATE_IN_USE", { cause: error });
    throw error;
  }

  await writeAudit({
    actor: session.user.id,
    action: "template.delete",
    objectType: "template",
    objectId: existing.id,
    before: { name: existing.name, description: existing.description, ...templateRulesOf(existing) },
  });
  return { id: existing.id };
}
