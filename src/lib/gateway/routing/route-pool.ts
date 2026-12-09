import { SUBSCRIPTION_PREFIX } from "@/lib/gateway/api-paths";
import { isSignInKind } from "@/lib/gateway/upstreams/provider-kinds";
import { GateError } from "@/lib/gateway/errors";
import { ANTHROPIC_ROUTE_PREFIX, API_ROUTE_PREFIX, modelAlias, plainModel } from "@/lib/gateway/catalog/model-alias";
import type { PublicModel } from "@/types/models";
import type { PoolMismatchHint, PooledRoute, PublicPool, RoutePool } from "@/types/routing";

const CONTROL_CHARS = /\p{Cc}+/gu;
const MAX_HINT_NAME_LENGTH = 200;

export function cleanModelName(value: string | undefined): string {
  if (!value) return "";
  return modelAlias(plainModel(value.replace(CONTROL_CHARS, "")).slice(0, MAX_HINT_NAME_LENGTH));
}

export function modelLabel(alias: string | undefined, requested?: string): string {
  const canonical = cleanModelName(alias);
  const raw = cleanModelName(requested);
  if (raw && canonical && raw !== canonical) return `${raw} -> ${canonical}`;
  return canonical || raw;
}

export function routePool(route: PooledRoute): RoutePool {
  if (isSignInKind(route.kind) || isSignInKind(route.provider?.kind ?? "")) return "subscription";
  return route.provider?.internal ? "internal" : "api";
}

export function routable(surface: RoutePool): (route: PooledRoute) => boolean {
  return (route) => {
    const pool = routePool(route);
    return pool === surface || (surface === "internal" && pool === "api");
  };
}

export function hiddenFrom(surface: RoutePool, routes: readonly PooledRoute[]): boolean {
  return surface !== "internal" && routes.length > 0 && routes.every((route) => routePool(route) === "internal");
}

export function subscriptionDirectModel(model: Pick<PublicModel, "pools" | "subscriptionDirect">): boolean {
  return Boolean(model.subscriptionDirect) && !model.pools.includes("subscription") && model.pools.includes("api");
}

export function effectivePool(
  pool: RoutePool,
  routes: readonly PooledRoute[],
  subscriptionDirect = false,
): RoutePool {
  if (
    pool === "subscription" &&
    subscriptionDirect &&
    !routes.some(routable("subscription")) &&
    routes.some(routable("api"))
  ) {
    return "api";
  }
  return pool;
}

export function listedIn(model: Pick<PublicModel, "pools" | "subscriptionDirect">, pool: PublicPool): boolean {
  if (pool === "subscription") return model.pools.includes("subscription") || subscriptionDirectModel(model);
  return !model.pools.length || model.pools.includes("api");
}

export function routeOf(model: string, surface: RoutePool): { alias: string; pool: RoutePool } {
  let requested = model.trim();
  if (requested.toLowerCase().startsWith(ANTHROPIC_ROUTE_PREFIX)) {
    requested = requested.slice(ANTHROPIC_ROUTE_PREFIX.length).trim();
  }
  const lower = requested.toLowerCase();
  const usesApiPool =
    surface === "subscription" &&
    lower.startsWith(API_ROUTE_PREFIX) &&
    lower.length > API_ROUTE_PREFIX.length;
  if (!usesApiPool) return { alias: requested, pool: surface };
  return { alias: plainModel(requested.slice(API_ROUTE_PREFIX.length).trim()), pool: "api" };
}

function callableName(alias: string | undefined, requested?: string): string {
  const raw = cleanModelName(requested);
  const canonical = cleanModelName(alias);
  const usable = (name: string) =>
    Boolean(name) && !name.startsWith(API_ROUTE_PREFIX) && !name.startsWith(ANTHROPIC_ROUTE_PREFIX);
  if (usable(raw)) return raw;
  return usable(canonical) ? canonical : "";
}

export function outsidePool(pool: RoutePool, surface: RoutePool = pool, hint?: PoolMismatchHint): GateError {
  const label = modelLabel(hint?.alias, hint?.requested);
  const subject = label ? `model ${label}` : "model";
  const name = callableName(hint?.alias, hint?.requested);
  if (pool === "subscription") {
    const message =
      hint?.hasApiRoute && name
        ? `${subject} has no subscription route; use ${API_ROUTE_PREFIX}${name}`
        : `${subject} has no subscription route`;
    return new GateError(404, "model_not_found", message, { param: "model" });
  }
  if (pool === "internal") {
    return new GateError(404, "model_not_found", `${subject} is only served by subscriptions`, { param: "model" });
  }
  if (surface === "subscription") {
    const message =
      hint?.hasSubscriptionRoute && name
        ? `${subject} has no API route; call ${name} without ${API_ROUTE_PREFIX} on ${SUBSCRIPTION_PREFIX}/v1`
        : `${subject} has no API route`;
    return new GateError(404, "model_not_found", message, { param: "model" });
  }
  return new GateError(
    404,
    "model_not_found",
    `${subject} is only served by subscriptions; call it through ${SUBSCRIPTION_PREFIX}/v1`,
    { param: "model" },
  );
}
