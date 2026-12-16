import "server-only";
import db from "@/lib/db/prisma";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { writeAudit } from "@/lib/audit";
import { modelAlias } from "@/lib/gateway/catalog/model-alias";
import { mediaModelFor } from "@/lib/gateway/media/media-catalog";
import { forgetMediaPrices } from "@/lib/gateway/media/media-price-cache";
import { normalizeRates, storedRates } from "@/lib/gateway/media/media-rates";
import type { JsonValue } from "@/lib/db/types";
import type { MediaCatalogModel, MediaRate } from "@/types/media";

export { cachedOperatorRates, forgetMediaPrices, operatorRates } from "@/lib/gateway/media/media-price-cache";

async function editableModel(alias: string): Promise<MediaCatalogModel> {
  if (!alias) throw new Error("NOT_FOUND");
  const model = await mediaModelFor(alias);
  if (!model) throw new Error("NOT_FOUND");
  return model;
}

function validRates(input: unknown): MediaRate[] {
  try {
    return normalizeRates(input);
  } catch {
    throw new Error("INVALID_RATES");
  }
}

async function settledModel(alias: string): Promise<MediaCatalogModel> {
  forgetMediaPrices();
  const model = await mediaModelFor(alias);
  if (!model) throw new Error("NOT_FOUND");
  return model;
}

export async function setMediaPrice(alias: string, rates: unknown): Promise<MediaCatalogModel> {
  const session = await requirePlatformPermission(PERMISSIONS.MODELS_MANAGE);
  const target = modelAlias(alias);
  const parsed = validRates(rates);
  const before = await editableModel(target);
  const stored = await db.orm.public.MediaPrice.select("rates").where({ alias: target }).first();
  await db.orm.public.MediaPrice.upsert({
    create: { alias: target, rates: parsed as unknown as JsonValue, updatedBy: session.user.id },
    update: { rates: parsed as unknown as JsonValue, updatedBy: session.user.id },
    conflictOn: { alias: target } as never,
  });
  const after = await settledModel(target);
  await writeAudit({
    actor: session.user.id,
    action: stored ? "media_price.update" : "media_price.create",
    objectType: "model",
    objectId: target,
    before: stored ? { rates: storedRates(stored.rates) ?? [] } : { source: before.pricing.source },
    after: { rates: parsed },
  });
  return after;
}

export async function clearMediaPrice(alias: string): Promise<MediaCatalogModel> {
  const session = await requirePlatformPermission(PERMISSIONS.MODELS_MANAGE);
  const target = modelAlias(alias);
  await editableModel(target);
  const stored = await db.orm.public.MediaPrice.select("rates").where({ alias: target }).first();
  await db.orm.public.MediaPrice.where({ alias: target }).deleteAndCount();
  const after = await settledModel(target);
  if (stored) {
    await writeAudit({
      actor: session.user.id,
      action: "media_price.delete",
      objectType: "model",
      objectId: target,
      before: { rates: storedRates(stored.rates) ?? [] },
      after: { source: after.pricing.source },
    });
  }
  return after;
}
