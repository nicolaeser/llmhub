import "server-only";
import { NextResponse } from "next/server";
import { gateRequest, gateResponse, modelPermitted } from "@/lib/gateway/access/gate";
import { GateError } from "@/lib/gateway/errors";
import { apiKeyRequest } from "@/lib/gateway/protocols/messages";
import { AUTO_MODEL, modelEntry } from "@/lib/gateway/core";
import { anthropicPublicIds } from "@/lib/gateway/catalog/anthropic-native";
import { ANTHROPIC_ROUTE_PREFIX, API_ROUTE_PREFIX, modelAlias } from "@/lib/gateway/catalog/model-alias";
import { hiddenExtraNamesOf, nameIndex } from "@/lib/gateway/catalog/model-names";
import { splitVariant, VARIANT_LABELS, variantAlias } from "@/lib/gateway/catalog/model-variants";
import { CODEX_VERSION_PARAM, codexCatalog } from "@/lib/gateway/catalog/codex-catalog";
import { catalogFacts } from "@/lib/gateway/catalog/model-context";
import { pricedModels } from "@/lib/gateway/catalog/model-pricing";
import { canonicalModel, modelResolver } from "@/lib/gateway/routing/name-route";
import { listedIn, routeOf, subscriptionDirectModel } from "@/lib/gateway/routing/route-pool";
import { modelRole } from "@/lib/models/model-role";
import type { JsonMap } from "@/types/gateway";
import type { PublicModel } from "@/types/models";
import type { PublicPool } from "@/types/routing";

const GATEWAY_DISCOVERY_LIMIT = "1000";

const CLAUDE_SHAPED = /claude|anthropic/i;

function routedId(id: string, pool: PublicPool, surface: PublicPool): string {
  return pool === surface ? id : `${API_ROUTE_PREFIX}${id}`;
}

function labelled(model: PublicModel, id: string, notes: string[]): PublicModel {
  if (!notes.length) return model;
  return { ...model, displayName: `${model.displayName || id} (${notes.join(", ")})` };
}

function listedOnPool(model: PublicModel, pool: PublicPool, surface: PublicPool): boolean {
  if (surface === "subscription" && pool === "api" && subscriptionDirectModel(model)) return false;
  return listedIn(model, pool);
}

function routedEntry(
  model: PublicModel,
  id: string,
  pool: PublicPool,
  surface: PublicPool,
  created: Date,
  notes: string[] = [],
): JsonMap {
  if (pool !== surface) {
    return modelEntry(routedId(id, pool, surface), created, model.pricing, labelled(model, id, ["API", ...notes]), "api");
  }
  const origin = labelled(model, id, notes);
  if (surface === "subscription" && subscriptionDirectModel(model)) {
    return modelEntry(id, created, model.pricing, origin, "api");
  }
  return surface === "subscription"
    ? modelEntry(id, created, model.subscriptionPricing, origin, "subscription")
    : modelEntry(id, created, model.pricing, origin);
}

function ownedNames(model: PublicModel, owners: ReadonlyMap<string, string>, includeHidden: boolean): string[] {
  const hidden = includeHidden ? null : new Set(hiddenExtraNamesOf(model.hiddenExtraNames, model.extraNames));
  return model.extraNames.filter((name) => owners.get(name) === model.alias && (!hidden || !hidden.has(name)));
}

function nameEntries(
  model: PublicModel,
  owners: ReadonlyMap<string, string>,
  pool: PublicPool,
  surface: PublicPool,
  created: Date,
  includeHidden: boolean,
): JsonMap[] {
  const notes = (name: string) => (model.displayName ? [name] : []);
  return ownedNames(model, owners, includeHidden).map((name) => routedEntry(model, name, pool, surface, created, notes(name)));
}

function variantEntries(model: PublicModel, pool: PublicPool, surface: PublicPool, created: Date, taken: ReadonlySet<string>) {
  const viaApi = pool !== surface;
  const directApi = !viaApi && surface === "subscription" && subscriptionDirectModel(model);
  const variantPool: PublicPool = directApi ? "api" : pool;
  const name = model.displayName || model.alias;
  return model.variants
    .filter((route) => route.pools.includes(variantPool) && !taken.has(variantAlias(model.alias, route.variant)))
    .map(({ variant }) => {
      const label = viaApi ? `${name} (API, ${VARIANT_LABELS[variant]})` : `${name} (${VARIANT_LABELS[variant]})`;
      const id = routedId(variantAlias(model.alias, variant), pool, surface);
      const route = viaApi || directApi ? "api" : surface === "subscription" ? "subscription" : undefined;
      return { ...modelEntry(id, created, null, { ...model, displayName: label }, route), variant };
    });
}

function routePools(surface: PublicPool): PublicPool[] {
  return surface === "subscription" ? ["subscription", "api"] : ["api"];
}

export function modelEntries(
  models: PublicModel[],
  surface: PublicPool,
  allowed: (alias: string) => boolean,
  created: Date,
  { extraNames = true }: { extraNames?: boolean } = {},
): JsonMap[] {
  const taken = new Set(models.map((model) => model.alias));
  const owners = extraNames ? nameIndex(models, taken) : new Map<string, string>();
  const permitted = models.filter((model) => allowed(model.alias));
  return routePools(surface).flatMap((pool) =>
    permitted
      .filter((model) => listedOnPool(model, pool, surface))
      .flatMap((model) => [
        routedEntry(model, model.alias, pool, surface, created),
        ...variantEntries(model, pool, surface, created, taken),
        ...nameEntries(model, owners, pool, surface, created, false),
      ]),
  );
}

export function extraNameEntries(models: PublicModel[], surface: PublicPool, allowed: (alias: string) => boolean, created: Date): JsonMap[] {
  const owners = nameIndex(models, new Set(models.map((model) => model.alias)));
  const permitted = models.filter((model) => allowed(model.alias));
  return routePools(surface).flatMap((pool) =>
    permitted.filter((model) => listedOnPool(model, pool, surface)).flatMap((model) => nameEntries(model, owners, pool, surface, created, true)),
  );
}

function nativeAliasEntries(
  models: PublicModel[],
  surface: PublicPool,
  allowed: (alias: string) => boolean,
  created: Date,
  resolve: (model: string) => string,
): JsonMap[] {
  return models
    .filter((model) => allowed(model.alias) && listedIn(model, surface))
    .flatMap((model) =>
      anthropicPublicIds(model.alias)
        .filter((id) => resolve(id) === model.alias)
        .map((id) => routedEntry(model, id, surface, surface, created)),
    );
}

export function gatewayDiscoveryEntries(entries: JsonMap[]): JsonMap[] {
  return entries
    .filter((entry) => modelRole([String(entry.id), String(entry.display_name ?? "")]) === "chat")
    .filter((entry) => !(entry.variant === "fast" || entry.variant === "ultrafast") || !CLAUDE_SHAPED.test(String(entry.id)))
    .map((entry) => {
      const id = String(entry.id);
      return CLAUDE_SHAPED.test(id) ? entry : { ...entry, id: `${ANTHROPIC_ROUTE_PREFIX}${id}` };
    });
}

function listResponse(data: JsonMap[]): Response {
  return NextResponse.json({
    object: "list",
    data,
    has_more: false,
    first_id: data[0]?.id ?? null,
    last_id: data.at(-1)?.id ?? null,
  });
}

function systemOneList(models: PublicModel[], allowed: (alias: string) => boolean, created: Date, sdk: boolean): Response {
  const owners = nameIndex(models, new Set(models.map((model) => model.alias)));
  const available = models.filter((model) => model.systemOne && listedIn(model, "api") && allowed(model.alias));
  if (!sdk) {
    return listResponse(available.flatMap((model) => [
      routedEntry(model, model.alias, "api", "api", created),
      ...nameEntries(model, owners, "api", "api", created, false),
    ]));
  }
  return NextResponse.json({
    models: available.flatMap((model) =>
      [model.alias, ...ownedNames(model, owners, false)].map((name) => ({
        name,
        description: model.displayName || model.alias,
        release_date: model.systemOne?.releaseDate ?? "",
      })),
    ),
  });
}

export function listModelsRoute(pool: PublicPool) {
  return async (req: Request): Promise<Response> => {
    try {
      const principal = await gateRequest(apiKeyRequest(req), pool);
      const created = new Date();
      const models = [...(await pricedModels(created)), AUTO_MODEL];
      const allowed = (alias: string) => modelPermitted(principal, alias);
      const query = new URL(req.url).searchParams;
      const typeSafe = req.headers.has("x-typesafe-sdk");
      if (pool === "api" && (typeSafe || query.get("output_modalities") === "decisions")) {
        return systemOneList(models, allowed, created, typeSafe);
      }
      if (query.has(CODEX_VERSION_PARAM)) {
        const aliases = modelEntries(models, pool, allowed, created, { extraNames: false });
        const named = extraNameEntries(models, pool, allowed, created);
        return NextResponse.json(codexCatalog(aliases, pool, await catalogFacts(), named));
      }
      const listed = modelEntries(models, pool, allowed, created);
      const gatewayDiscovery = pool === "subscription" && query.get("limit") === GATEWAY_DISCOVERY_LIMIT;
      if (!gatewayDiscovery) return listResponse(listed);
      const native = nativeAliasEntries(models, pool, allowed, created, await modelResolver());
      return listResponse(gatewayDiscoveryEntries([...listed, ...native]));
    } catch (err) {
      return gateResponse(err, req);
    }
  };
}

export function retrieveModelRoute(pool: PublicPool) {
  return async (req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> => {
    try {
      const principal = await gateRequest(apiKeyRequest(req), pool);
      const requested = modelAlias((await ctx.params).id);
      const { alias } = routeOf(requested, pool);
      const listId = requested.toLowerCase().startsWith(ANTHROPIC_ROUTE_PREFIX)
        ? requested.slice(ANTHROPIC_ROUTE_PREFIX.length)
        : requested;
      const created = new Date();
      const base = splitVariant(alias)?.alias;
      const resolved = await canonicalModel(alias);
      const named = resolved === alias ? undefined : resolved;
      const lookup = [alias, base, named].filter((name): name is string => Boolean(name));
      const models = alias === AUTO_MODEL.alias ? [AUTO_MODEL] : await pricedModels(created, lookup);
      const allowed = (model: string) => modelPermitted(principal, model);
      const entries = [
        ...modelEntries(models, pool, allowed, created, { extraNames: false }),
        ...extraNameEntries(models, pool, allowed, created),
      ];
      const ownerId = named && listId.endsWith(alias) ? `${listId.slice(0, listId.length - alias.length)}${named}` : named;
      const directId =
        pool === "subscription" && listId.toLowerCase().startsWith(API_ROUTE_PREFIX)
          ? listId.slice(API_ROUTE_PREFIX.length)
          : undefined;
      const directOwnerId =
        directId && named && directId.endsWith(alias)
          ? `${directId.slice(0, directId.length - alias.length)}${named}`
          : undefined;
      const entry =
        entries.find((candidate) => candidate.id === listId) ??
        (ownerId ? entries.find((candidate) => candidate.id === ownerId) : undefined) ??
        (directId ? entries.find((candidate) => candidate.id === directId && candidate.route === "api") : undefined) ??
        (directOwnerId ? entries.find((candidate) => candidate.id === directOwnerId && candidate.route === "api") : undefined);
      if (!entry) throw new GateError(404, "model_not_found", "model not found", { param: "id" });
      return NextResponse.json({ ...entry, id: requested });
    } catch (err) {
      return gateResponse(err, req);
    }
  };
}
