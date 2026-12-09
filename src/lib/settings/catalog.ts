import "server-only";

import { requirePlatformPermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { writeAudit } from "@/lib/audit";
import { jevAliasRoutable, jevCustomBaseUrl, jevRoute, probeJev } from "@/lib/gateway/catalog/jev";
import { DEFAULT_JEV_SETTINGS, jevCallsEndpoint } from "@/lib/gateway/catalog/jev-source";
import { modelAlias } from "@/lib/gateway/catalog/model-alias";
import { assertModelRoles, featureModelChoices, routedProviderNames } from "@/lib/models/aliases";
import { DEFAULT_JEV_MODEL } from "@/lib/gateway/catalog/model-catalog";
import { catalogRouting, getEnterprise, normalizeVectorDefaults, patchEnterprise } from "@/lib/settings/enterprise";
import { catalogSettingsSchema, jevSettingsInputSchema } from "@/schemas/settings";
import type { Permission } from "@/types/auth";
import type { JevConnectionTest, JevSettings } from "@/types/model-catalog";
import type { CatalogSettingsView, Enterprise, JevSettingsInput } from "@/types/settings";
import type { VectorStoreDefaults } from "@/types/rag";

async function view(enterprise: Enterprise, permissions: readonly Permission[]): Promise<CatalogSettingsView> {
  const routing = catalogRouting(enterprise);
  const jev = enterprise.catalog_jev ?? DEFAULT_JEV_SETTINGS;
  const models = await featureModelChoices();
  return {
    settings: {
      catalog_auto_routes: routing.autoRoutes,
      catalog_min_confidence: routing.minConfidence,
      catalog_jev: {
        enabled: jev.enabled,
        source: jev.source,
        model: jev.model || DEFAULT_JEV_MODEL,
        alias: jev.alias,
        base_url: jev.base_url,
        internal: jev.internal,
        api_key: "",
        clear_api_key: false,
      },
      vector_stores: normalizeVectorDefaults(enterprise.vector_stores),
    },
    jevKeySet: Boolean(jev.api_key),
    jevProviders: await routedProviderNames(
      "internal",
      models.map((model) => model.alias),
    ),
    models,
    canManage: hasPerm(permissions, PERMISSIONS.SETTINGS_MANAGE),
  };
}

async function assertNewAliases(next: VectorStoreDefaults, previous: VectorStoreDefaults) {
  await assertModelRoles([
    { alias: next.embedding_model === previous.embedding_model ? "" : next.embedding_model, role: "embedding" },
    { alias: next.ocr_model === previous.ocr_model ? "" : next.ocr_model, role: "ocr" },
    { alias: next.rerank_model === previous.rerank_model ? "" : next.rerank_model, role: "rerank" },
  ]);
}

export function resolveJevInput(input: JevSettingsInput, current: JevSettings): JevSettings {
  const source = input.source ?? current.source;
  const internal = source === "custom" && (input.internal ?? (current.source === "custom" && current.internal));
  const baseUrl =
    source === "custom"
      ? jevCustomBaseUrl(input.base_url ?? current.base_url, internal, current.base_url)
      : source === "system_one"
        ? ""
        : current.base_url;
  const keyMoves = jevCallsEndpoint(source) && baseUrl !== current.base_url;
  if (keyMoves && current.api_key && !input.api_key && !input.clear_api_key) throw new Error("JEV_KEY_REENTER");
  return {
    enabled: input.enabled,
    source,
    model: input.model || DEFAULT_JEV_MODEL,
    alias: input.alias === undefined ? current.alias : modelAlias(input.alias),
    api_key: input.clear_api_key ? "" : input.api_key || current.api_key,
    base_url: baseUrl,
    internal,
  };
}

async function assertJevUsable(next: JevSettings, current: JevSettings, required: boolean): Promise<void> {
  if (next.source === "system_one" && required && !next.api_key) throw new Error("JEV_KEY_REQUIRED");
  if (next.source !== "provider") return;
  if (!next.alias) {
    if (required) throw new Error("MODEL_REQUIRED");
    return;
  }
  if (next.alias !== current.alias) await assertModelRoles([{ alias: next.alias, role: "chat" }]);
  else if (required && !(await jevAliasRoutable(next.alias))) throw new Error("MODEL_NOT_ROUTABLE");
}

function currentJev(enterprise: Enterprise): JevSettings {
  return enterprise.catalog_jev ?? DEFAULT_JEV_SETTINGS;
}

export async function loadCatalogSettings() {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_READ);
  return view(await getEnterprise(), session.permissions);
}

export async function saveCatalogSettings(raw: unknown) {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_MANAGE);
  const parsed = catalogSettingsSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const { catalog_jev: jevInput, ...rest } = parsed.data;
  const current = await getEnterprise();
  const stored = currentJev(current);
  const jev = resolveJevInput(jevInput, stored);
  await assertJevUsable(jev, stored, jev.enabled);
  await assertNewAliases(rest.vector_stores, normalizeVectorDefaults(current.vector_stores));
  const enterprise = await patchEnterprise({ ...rest, catalog_jev: jev });
  const visible = { ...jev, api_key: undefined };
  await writeAudit({
    actor: session.user.id,
    action: "settings.catalog",
    objectType: "enterprise",
    objectId: "enterprise",
    after: { ...rest, catalog_jev: { ...visible, api_key_changed: Boolean(jevInput.api_key) || jevInput.clear_api_key } },
  });
  return view(enterprise, session.permissions);
}

export async function testJevConnection(raw: unknown): Promise<JevConnectionTest> {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_MANAGE);
  const parsed = jevSettingsInputSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const stored = currentJev(await getEnterprise());
  const next = resolveJevInput(parsed.data, stored);
  await assertJevUsable(next, stored, true);
  const route = await jevRoute(next, { ignoreEnabled: true });
  if (!route) throw new Error(next.source === "provider" ? "MODEL_NOT_ROUTABLE" : "JEV_KEY_REQUIRED");
  const result = await probeJev(route, next.source);
  await writeAudit({
    actor: session.user.id,
    action: "settings.catalog_jev_test",
    objectType: "enterprise",
    objectId: "enterprise",
    after: {
      source: next.source,
      model: result.model,
      ...(next.source === "custom" ? { base_url: next.base_url, internal: next.internal } : {}),
      answered: result.answered,
      ...(result.answered ? {} : { code: result.code }),
    },
  });
  return result;
}
