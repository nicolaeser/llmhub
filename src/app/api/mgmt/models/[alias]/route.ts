import db from "@/lib/db/prisma";
import { patchModelGroup } from "@/lib/models/group-patch";
import { deleteModelGroup, loadModels } from "@/lib/models/groups";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { modelAlias } from "@/lib/gateway/catalog/model-alias";
import { deploymentInputs, priceWindowInputs } from "@/lib/management/deployments";
import { managementRoute, notFound, readBody, respond } from "@/lib/management/http";
import { serializeModelAlias } from "@/lib/management/serialize";
import { modelAliasUpdateSchema } from "@/schemas/management";

export const dynamic = "force-dynamic";

export const GET = managementRoute<{ alias: string }>(PERMISSIONS.MODELS_READ, async ({ params }) => {
  const alias = modelAlias(params.alias);
  const group = (await loadModels()).groups.find((row) => row.alias === alias);
  if (!group) throw notFound("model alias");
  return respond(serializeModelAlias(group));
});

export const PATCH = managementRoute<{ alias: string }>(PERMISSIONS.MODELS_MANAGE, async ({ req, params }) => {
  const body = await readBody(req, modelAliasUpdateSchema);
  const stored = body.deployments
    ? await db.orm.public.ModelGroup.select("alias")
        .include("deployments", (deployments) => deployments.select("id", "kind", "baseUrl", "providerId"))
        .where({ alias: modelAlias(params.alias) })
        .first()
    : null;
  const group = await patchModelGroup(params.alias, {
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
    strategy: body.strategy,
    billingMode: body.billing_mode,
    priceInput: body.price_input_per_1k,
    priceOutput: body.price_output_per_1k,
    priceTimeZone: body.price_time_zone,
    priceWindows: priceWindowInputs(body.price_schedule),
    numRetries: body.num_retries,
    overflowGroup: body.overflow_group,
    fallbackGroups: body.fallback_groups,
    deployments: body.deployments ? await deploymentInputs(body.deployments, stored?.deployments ?? []) : undefined,
  }).catch((err) => {
    throw err instanceof Error && err.message === "NOT_FOUND" ? notFound("model alias") : err;
  });
  return respond(serializeModelAlias(group));
});

export const DELETE = managementRoute<{ alias: string }>(PERMISSIONS.MODELS_MANAGE, async ({ params }) => {
  const deleted = await deleteModelGroup(params.alias);
  return respond({ object: "model_alias", alias: deleted.alias, deleted: true });
});
