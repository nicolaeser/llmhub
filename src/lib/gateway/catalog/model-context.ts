import "server-only";
import db from "@/lib/db/prisma";
import { asStringArray } from "@/lib/gateway/core";
import { nameIndex } from "@/lib/gateway/catalog/model-names";
import { modeSupport } from "@/lib/gateway/dispatch/service-mode";
import { routePool } from "@/lib/gateway/routing/route-pool";
import { discoveredOf } from "@/lib/gateway/upstreams/provider-prices";
import type { CatalogFacts, ContextGroup, ModelVariant } from "@/types/models";
import type { RoutePool } from "@/types/routing";

const SPEED_VARIANTS: readonly ModelVariant[] = ["fast", "ultrafast"];
const POOLS: readonly RoutePool[] = ["api", "subscription", "internal"];

export function routeCatalogFacts(groups: ContextGroup[]): CatalogFacts {
  const windows: Record<RoutePool, Map<string, number>> = {
    api: new Map(),
    subscription: new Map(),
    internal: new Map(),
  };
  const speeds: Record<RoutePool, Map<string, ModelVariant[]>> = {
    api: new Map(),
    subscription: new Map(),
    internal: new Map(),
  };
  for (const group of groups) {
    let hasSubscription = false;
    let hasApi = false;
    for (const route of group.deployments) {
      const pool = routePool(route);
      if (pool === "subscription") hasSubscription = true;
      if (pool === "api") hasApi = true;
      const found = discoveredOf(route.provider?.discovered).find((model) => model.id === route.model);
      if (found && found.contextLength > 0) {
        const known = windows[pool].get(group.alias);
        windows[pool].set(group.alias, known ? Math.min(known, found.contextLength) : found.contextLength);
      }
      const facts = found ? { serviceTiers: found.serviceTiers, accessPrograms: found.accessPrograms } : undefined;
      const confirmed = SPEED_VARIANTS.filter(
        (variant) => modeSupport({ kind: route.kind, model: route.model, facts }, variant) === "confirmed",
      );
      const known = speeds[pool].get(group.alias) ?? [];
      speeds[pool].set(
        group.alias,
        SPEED_VARIANTS.filter((variant) => known.includes(variant) || confirmed.includes(variant)),
      );
    }
    if (group.subscriptionDirect && !hasSubscription && hasApi) {
      const apiWindow = windows.api.get(group.alias);
      if (apiWindow !== undefined) windows.subscription.set(group.alias, apiWindow);
      const apiSpeeds = speeds.api.get(group.alias);
      if (apiSpeeds) speeds.subscription.set(group.alias, apiSpeeds);
    }
  }
  const taken = new Set(groups.map((group) => group.alias));
  for (const [name, alias] of nameIndex(groups, taken)) {
    for (const pool of POOLS) {
      const window = windows[pool].get(alias);
      if (window !== undefined) windows[pool].set(name, window);
      const speed = speeds[pool].get(alias);
      if (speed) speeds[pool].set(name, speed);
    }
  }
  return { windows, speeds };
}

export async function catalogFacts(): Promise<CatalogFacts> {
  const groups = await db.orm.public.ModelGroup.select("alias", "extraNames", "subscriptionDirect")
    .include("deployments", (deployments) =>
      deployments.select("kind", "model").include("provider", (provider) => provider.select("kind", "internal", "discovered")),
    )
    .where({ enabled: true })
    .all();
  return routeCatalogFacts(
    groups.map((group) => ({
      ...group,
      extraNames: asStringArray(group.extraNames),
      subscriptionDirect: Boolean(group.subscriptionDirect),
    })),
  );
}
