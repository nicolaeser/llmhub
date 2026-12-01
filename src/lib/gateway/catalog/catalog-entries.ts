import "server-only";
import db from "@/lib/db/prisma";
import { newModelMode, planCatalog } from "@/lib/gateway/catalog/model-catalog";
import { asStringArray } from "@/lib/gateway/core";
import { discoveredOf } from "@/lib/gateway/upstreams/provider-prices";
import type { CatalogEntryPlan } from "@/types/model-catalog";

export const STORED_FIELDS = [
  "providerId",
  "upstreamId",
  "name",
  "vendor",
  "alias",
  "source",
  "confidence",
  "disabled",
  "classifiedAt",
  "updatedAt",
] as const;

export type StoredRow = {
  providerId: string;
  upstreamId: string;
  name: string;
  vendor: string;
  alias: string;
  source: string;
  confidence: number;
  disabled: boolean;
  classifiedAt: Date | null;
  updatedAt: Date;
};

export function entryKey(row: { providerId: string; upstreamId: string }): string {
  return `${row.providerId}\u0000${row.upstreamId}`;
}

export async function catalogInputs() {
  const [providers, groupRows, deployments, stored] = await Promise.all([
    db.orm.public.ProviderConnection.select("id", "name", "kind", "internal", "newModels", "discovered")
      .orderBy((provider) => provider.createdAt.asc())
      .all(),
    db.orm.public.ModelGroup.select("alias", "vendor", "displayName", "autoRoutes", "extraNames")
      .orderBy((group) => group.alias.asc())
      .all(),
    db.orm.public.Deployment.select("providerId", "model", "groupAlias").all(),
    db.orm.public.CatalogEntry.select(...STORED_FIELDS).all(),
  ]);
  const groups = groupRows.map((group) => ({ ...group, extraNames: asStringArray(group.extraNames) }));
  const discovered = new Map(providers.map((provider) => [provider.id, discoveredOf(provider.discovered)]));
  const plan = planCatalog({
    providers: providers.map((provider) => ({
      id: provider.id,
      kind: provider.kind,
      newModels: newModelMode(provider.newModels),
      models: (discovered.get(provider.id) ?? []).map((model) => ({ id: model.id, name: model.name })),
    })),
    groups,
    routes: deployments.flatMap((dep) =>
      dep.providerId ? [{ providerId: dep.providerId, model: dep.model, groupAlias: dep.groupAlias }] : [],
    ),
    stored,
  });
  return { providers, groups, stored, discovered, plan };
}

function changed(prior: StoredRow, entry: CatalogEntryPlan): boolean {
  return (
    prior.name !== entry.name ||
    prior.vendor !== entry.vendor ||
    prior.alias !== entry.alias ||
    prior.source !== entry.source ||
    prior.confidence !== entry.confidence ||
    (prior.classifiedAt?.getTime() ?? null) !== (entry.classifiedAt?.getTime() ?? null)
  );
}

function entryData(entry: CatalogEntryPlan) {
  return {
    name: entry.name,
    vendor: entry.vendor,
    alias: entry.alias,
    source: entry.source,
    confidence: entry.confidence,
    classifiedAt: entry.classifiedAt,
  };
}

export async function persist(entries: CatalogEntryPlan[], stored: StoredRow[]): Promise<void> {
  const keep = new Set(entries.map(entryKey));
  const priorByKey = new Map(stored.map((row) => [entryKey(row), row]));
  const stale = new Map<string, string[]>();
  for (const row of stored) {
    if (!keep.has(entryKey(row))) stale.set(row.providerId, [...(stale.get(row.providerId) ?? []), row.upstreamId]);
  }
  for (const [providerId, upstreamIds] of stale) {
    await db.orm.public.CatalogEntry.where({ providerId })
      .where((entry) => entry.upstreamId.in(upstreamIds))
      .deleteAndCount();
  }
  const fresh = entries.filter((entry) => !priorByKey.has(entryKey(entry)));
  if (fresh.length) {
    await db.orm.public.CatalogEntry.createAndCount(
      fresh.map((entry) => ({
        providerId: entry.providerId,
        upstreamId: entry.upstreamId,
        disabled: entry.disabled,
        ...entryData(entry),
      })),
      { onConflict: "skip" },
    );
  }
  for (const entry of entries) {
    const prior = priorByKey.get(entryKey(entry));
    if (!prior || !changed(prior, entry)) continue;
    await db.orm.public.CatalogEntry.where({
      providerId: entry.providerId,
      upstreamId: entry.upstreamId,
      updatedAt: prior.updatedAt,
    }).updateAndCount(entryData(entry));
  }
}

export async function reconcile(): Promise<void> {
  const inputs = await catalogInputs();
  await persist(inputs.plan.entries, inputs.stored);
}

export async function catalogTargets(providerId: string): Promise<Map<string, CatalogEntryPlan>> {
  const { plan } = await catalogInputs();
  return new Map(
    plan.entries.filter((entry) => entry.providerId === providerId).map((entry) => [entry.upstreamId, entry]),
  );
}
