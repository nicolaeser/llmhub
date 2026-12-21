import "server-only";
import { z } from "zod";
import db from "@/lib/db/prisma";
import { asStringArray, KNOWN_KINDS } from "@/lib/gateway/core";
import { modelAlias } from "@/lib/gateway/catalog/model-alias";
import { priceWindowInputs } from "@/lib/management/deployments";
import { notFound } from "@/lib/management/http";
import { serializeModelAlias, serializeProvider } from "@/lib/management/serialize";
import { createModelGroup, loadModels, updateModelGroup } from "@/lib/models/groups";
import { discoverProvider, importProviderModels, loadProviders, updateProvider } from "@/lib/providers/connections";
import { confirmField, defineTool, idField, listSummary, pageFields, paginate, type SystemTool } from "@/lib/mcp/system/tool-kit";
import { modelAliasCreateSchema, modelAliasUpdateSchema, providerImportSchema, providerUpdateSchema } from "@/schemas/management";
import type { DeploymentInput } from "@/types/models";

const MAX_DEPLOYMENTS = 100;

const aliasField = z.string().trim().min(1).max(200).describe("Model alias");
const providerId = idField("Provider");
const cost = z.number().min(0).max(1_000_000_000);

const deploymentField = z
  .strictObject({
    id: z.string().trim().min(1).max(64).optional().describe("Id of an existing deployment of this model to keep; omit for a new one"),
    provider_id: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe("Provider connection that serves this deployment. The deployment then uses that provider's address and credentials."),
    kind: z
      .string()
      .refine((value) => KNOWN_KINDS.has(value), "unknown provider kind")
      .optional()
      .describe("Provider kind, only for a deployment without provider_id"),
    base_url: z.string().trim().max(2000).optional().describe("Upstream address, only for a deployment without provider_id"),
    model: z.string().trim().min(1).max(200).describe("Upstream model id"),
    weight: z.number().int().min(1).max(1000).default(1),
    cost_input_per_1k: cost.default(0),
    cost_output_per_1k: cost.default(0),
  })
  .refine((dep) => !dep.provider_id || dep.base_url === undefined, {
    message: "base_url is not accepted with provider_id; the deployment uses the provider's address",
    path: ["base_url"],
  })
  .refine((dep) => !dep.provider_id || dep.kind === undefined, {
    message: "kind is not accepted with provider_id; the deployment uses the provider's kind",
    path: ["kind"],
  });

const deploymentsField = z.array(deploymentField).max(MAX_DEPLOYMENTS);

type DeploymentArgs = z.output<typeof deploymentField>;
type StoredDeployment = { id: string; kind: string; baseUrl: string; providerId: string | null };

export async function systemDeployments(rows: readonly DeploymentArgs[], stored: readonly StoredDeployment[] = []): Promise<DeploymentInput[]> {
  const ids = [...new Set(rows.flatMap((row) => (row.provider_id ? [row.provider_id] : [])))];
  const providers = ids.length
    ? await db.orm.public.ProviderConnection.where((provider) => provider.id.in(ids))
        .select("id", "kind")
        .all()
    : [];
  const kinds = new Map(providers.map((row) => [row.id, row.kind]));
  if (ids.some((id) => !kinds.has(id))) throw notFound("provider");
  const previous = new Map(stored.map((dep) => [dep.id, dep]));
  return rows.map((row) => {
    const base = {
      ...(row.id ? { id: row.id } : {}),
      model: row.model,
      weight: row.weight,
      costInput: row.cost_input_per_1k,
      costOutput: row.cost_output_per_1k,
    };
    if (!row.provider_id) {
      return { ...base, kind: row.kind ?? "openai_compat", baseUrl: row.base_url ?? "", providerId: null };
    }
    const kept = row.id ? previous.get(row.id) : undefined;
    if (kept && kept.providerId === row.provider_id) {
      return { ...base, kind: kept.kind, baseUrl: kept.baseUrl, providerId: row.provider_id };
    }
    return { ...base, kind: kinds.get(row.provider_id) ?? "openai_compat", baseUrl: "", providerId: row.provider_id };
  });
}

async function storedModel(alias: string) {
  const existing = await db.orm.public.ModelGroup.where({ alias: modelAlias(alias) })
    .include("deployments")
    .first();
  if (!existing) throw notFound("model alias");
  return existing;
}

const createFields = modelAliasCreateSchema.omit({ deployments: true }).shape;
const updateFields = modelAliasUpdateSchema.omit({ deployments: true }).shape;

export const deploymentsListTool = defineTool({
  name: "catalog_list_deployments",
  area: "catalog",
  title: "List model deployments",
  description:
    "Deployments behind model aliases, one row each: alias, provider, upstream model, weight, and purchase costs (costs need pricing:read or models:manage). Filter by alias or provider.",
  input: z.strictObject({
    alias: z.string().trim().max(200).optional().describe("Exact model alias"),
    provider_id: z.string().trim().max(64).optional(),
    ...pageFields,
  }),
  permissions: ["models:read"],
  platformOnly: true,
  readOnly: true,
  idempotent: true,
  async run(args) {
    const { groups } = await loadModels();
    const wanted = args.alias ? modelAlias(args.alias) : "";
    const rows = groups
      .filter((group) => !wanted || group.alias === wanted)
      .flatMap((group) =>
        serializeModelAlias(group).deployments.map((dep) => ({ object: "deployment", alias: group.alias, enabled: group.enabled, ...dep })),
      )
      .filter((dep) => !args.provider_id || dep.provider_id === args.provider_id);
    const page = paginate(rows, args);
    return { summary: listSummary("deployments", page), data: page };
  },
});

export const modelCreateTool = defineTool({
  name: "manage_create_model",
  area: "manage",
  title: "Create a model",
  description:
    "Creates a model alias with routing, prices, and deployments. A deployment with provider_id uses that provider's address and credentials; base_url and kind are only for deployments without a provider.",
  input: z.strictObject({ ...createFields, deployments: deploymentsField.default([]) }),
  permissions: ["models:manage"],
  platformOnly: true,
  readOnly: false,
  async run(body) {
    const group = await createModelGroup({
      alias: body.alias,
      enabled: body.enabled,
      vendor: body.vendor,
      displayName: body.display_name,
      autoRoutes: body.auto_routes,
      variants: body.variants,
      extraNames: body.extra_names,
      hiddenExtraNames: body.hidden_extra_names,
      subscriptionDirect: body.subscription_direct,
      mergeSystemMessages: body.merge_system_messages,
      sessionAffinity: body.session_affinity,
      strategy: body.strategy,
      billingMode: body.billing_mode,
      priceInput: body.price_input_per_1k,
      priceOutput: body.price_output_per_1k,
      priceTimeZone: body.price_time_zone,
      priceWindows: priceWindowInputs(body.price_schedule),
      numRetries: body.num_retries,
      overflowGroup: body.overflow_group,
      fallbackGroups: body.fallback_groups,
      deployments: await systemDeployments(body.deployments),
    });
    const data = serializeModelAlias(group);
    return { summary: `Created model ${data.alias} with ${data.deployments.length} deployments.`, data };
  },
});

export const modelUpdateTool = defineTool({
  name: "manage_update_model",
  area: "manage",
  title: "Update a model",
  description:
    "Changes the settings you pass on a model alias (routing, prices, names, fallbacks) or renames it with new_alias (keeping the old name in extra_names unless keep_old_name is false); omitted fields keep their value. Deployments stay as they are; use manage_set_model_deployments for them.",
  input: z.strictObject({ alias: aliasField, ...updateFields }),
  permissions: ["models:manage"],
  platformOnly: true,
  readOnly: false,
  idempotent: true,
  async run(body) {
    const existing = await storedModel(body.alias);
    const group = await updateModelGroup({
      alias: existing.alias,
      newAlias: body.new_alias,
      keepOldName: body.keep_old_name,
      enabled: body.enabled,
      vendor: body.vendor,
      displayName: body.display_name,
      autoRoutes: body.auto_routes,
      variants: body.variants,
      extraNames: body.extra_names,
      hiddenExtraNames: body.hidden_extra_names,
      subscriptionDirect: body.subscription_direct,
      mergeSystemMessages: body.merge_system_messages,
      sessionAffinity: body.session_affinity,
      strategy: body.strategy ?? existing.strategy,
      billingMode: body.billing_mode ?? existing.billingMode,
      priceInput: body.price_input_per_1k,
      priceOutput: body.price_output_per_1k,
      priceTimeZone: body.price_time_zone,
      priceWindows: priceWindowInputs(body.price_schedule),
      numRetries: body.num_retries ?? existing.numRetries,
      overflowGroup: body.overflow_group ?? existing.overflowGroup,
      fallbackGroups: body.fallback_groups ?? asStringArray(existing.fallbackGroups),
    });
    const data = serializeModelAlias(group);
    return { summary: `Updated model ${data.alias}.`, data };
  },
});

export const modelDeploymentsTool = defineTool({
  name: "manage_set_model_deployments",
  area: "manage",
  title: "Replace model deployments",
  description:
    "Replaces the deployments of a model alias. Pass the id of every deployment to keep (read them with catalog_list_deployments); deployments you leave out are removed. A deployment with provider_id uses that provider's address and credentials.",
  input: z.strictObject({ alias: aliasField, deployments: deploymentsField, confirm: confirmField }),
  permissions: ["models:manage"],
  platformOnly: true,
  readOnly: false,
  destructive: true,
  idempotent: true,
  async run(args) {
    const existing = await storedModel(args.alias);
    const group = await updateModelGroup({
      alias: existing.alias,
      strategy: existing.strategy,
      numRetries: existing.numRetries,
      overflowGroup: existing.overflowGroup,
      fallbackGroups: asStringArray(existing.fallbackGroups),
      deployments: await systemDeployments(args.deployments, existing.deployments),
    });
    const data = serializeModelAlias(group);
    return { summary: `Model ${data.alias} now has ${data.deployments.length} deployments.`, data };
  },
});

function providerSummary(provider: Parameters<typeof serializeProvider>[0]) {
  const { models, ...rest } = serializeProvider(provider);
  return { ...rest, model_count: models.length };
}

const providerSettings = providerUpdateSchema.omit({ api_key: true, base_url: true, vertex: true }).shape;

export const providerUpdateTool = defineTool({
  name: "manage_update_provider",
  area: "manage",
  title: "Update provider settings",
  description:
    "Changes non-secret settings of a provider connection: name, enabled (false stops routing to it), internal, new-model mode, concurrency, and the usage ceiling of a subscription account (usage_ceiling, 10 to 100 percent of every limit window). Address and credentials cannot be changed here and are never returned.",
  input: z.strictObject({ id: providerId, ...providerSettings }),
  permissions: ["providers:manage"],
  platformOnly: true,
  readOnly: false,
  idempotent: true,
  async run(args) {
    const existing = (await loadProviders()).connected.find((row) => row.id === args.id);
    if (!existing) throw notFound("provider");
    const { provider } = await updateProvider({
      id: existing.id,
      name: args.name ?? "",
      baseUrl: existing.baseUrl,
      apiKey: "",
      enabled: args.enabled,
      internal: args.internal,
      newModels: args.new_models,
      concurrency: { limit: args.max_concurrency, adaptive: args.adaptive_concurrency },
      usageCeiling: args.usage_ceiling,
    });
    const data = providerSummary(provider);
    return { summary: `Provider ${data.name} is ${data.enabled ? "enabled" : "disabled"}.`, data };
  },
});

export const providerRefreshTool = defineTool({
  name: "manage_refresh_provider_models",
  area: "manage",
  title: "Refresh provider models",
  description:
    "Asks a provider for its current model list with its stored credentials and returns the models with the alias each would get and whether that alias exists.",
  input: z.strictObject({ id: providerId, ...pageFields }),
  permissions: ["providers:manage"],
  platformOnly: true,
  readOnly: false,
  idempotent: true,
  async run(args) {
    const { provider, models } = await discoverProvider(args.id);
    const page = paginate(models, args);
    return {
      summary: `Provider ${provider.name} offers ${listSummary("models", page)}`,
      data: { provider: providerSummary(provider), models: page },
    };
  },
});

export const providerImportTool = defineTool({
  name: "manage_import_provider_models",
  area: "manage",
  title: "Import provider models",
  description:
    "Adds deployments for a provider's models to model aliases, creating aliases that do not exist yet. Pass upstream model ids, or none to import every discovered model (200 at most).",
  input: z.strictObject({ id: providerId, ...providerImportSchema.shape }),
  permissions: ["providers:manage"],
  platformOnly: true,
  readOnly: false,
  async run(args) {
    const imported = await importProviderModels({ id: args.id, models: args.models, strategy: args.strategy });
    const data = {
      object: "provider_import",
      provider: providerSummary(imported.provider),
      added: imported.added,
      updated: imported.updated,
      strategy: imported.strategy,
    };
    return { summary: `Imported from ${data.provider.name}: ${data.added} added, ${data.updated} updated.`, data };
  },
});

export const MODEL_TOOLS: readonly SystemTool[] = [
  deploymentsListTool,
  modelCreateTool,
  modelUpdateTool,
  modelDeploymentsTool,
  providerUpdateTool,
  providerRefreshTool,
  providerImportTool,
];
