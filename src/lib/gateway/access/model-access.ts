import "server-only";
import db from "@/lib/db/prisma";
import { asStringArray } from "@/lib/gateway/core";
import { modelPolicies, resolveAccess } from "@/lib/gateway/access/model-policy";
import { hiddenFrom, routePool } from "@/lib/gateway/routing/route-pool";
import type { ModelAccess, ModelPolicy, TemplateRules } from "@/types/model-templates";

export const TEMPLATE_RULE_FIELDS = [
  "id",
  "models",
  "patterns",
  "providerIds",
  "regions",
  "zdrOnly",
  "noTrainingOnly",
  "maxRetentionDays",
] as const;

export async function loadModelPolicies(): Promise<ModelPolicy[]> {
  const [groups, providers] = await Promise.all([
    db.orm.public.ModelGroup.select("alias", "overflowGroup", "fallbackGroups")
      .include("deployments", (deployments) =>
        deployments.select("kind", "providerId").include("provider", (provider) => provider.select("kind", "internal")),
      )
      .orderBy((group) => group.alias.asc())
      .all(),
    db.orm.public.ProviderConnection.select("id", "zdr", "retentionDays", "region", "noTraining").where({ internal: false }).all(),
  ]);
  return modelPolicies(
    groups
      .filter((group) => !hiddenFrom("api", group.deployments))
      .map((group) => ({
        alias: group.alias,
        providerIds: group.deployments
          .filter((deployment) => routePool(deployment) !== "internal")
          .map((deployment) => deployment.providerId),
        overflowGroup: group.overflowGroup,
        fallbackGroups: asStringArray(group.fallbackGroups),
      })),
    providers,
  );
}

export async function modelAccess(explicit: string[], templates: TemplateRules[]): Promise<ModelAccess> {
  if (!templates.length) return { models: explicit, limits: {} };
  return resolveAccess(explicit, templates, await loadModelPolicies());
}
