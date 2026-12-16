import "server-only";
import db from "@/lib/db/prisma";
import { modelAlias } from "@/lib/gateway/catalog/model-alias";
import {
  keepPriceSnapshot,
  priceGeneration,
  priceSnapshot,
  snapshotFresh,
  staleMediaPrices,
  type MediaPriceSnapshot,
} from "@/lib/gateway/media/media-price-snapshot";
import { storedRates } from "@/lib/gateway/media/media-rates";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import type { MediaRate } from "@/types/media";

export { cachedOperatorRates, MEDIA_PRICE_TTL_MS } from "@/lib/gateway/media/media-price-snapshot";

let loading: { promise: Promise<MediaPriceSnapshot>; generation: number } | null = null;

async function readPrices(): Promise<Map<string, MediaRate[]>> {
  const rows = await db.orm.public.MediaPrice.select("alias", "rates").all();
  const prices = new Map<string, MediaRate[]>();
  for (const row of rows) {
    const rates = storedRates(row.rates);
    if (rates) prices.set(row.alias, rates);
    else logger.warn("billing.media_price_invalid", { model: row.alias });
  }
  return prices;
}

function reload(): Promise<MediaPriceSnapshot> {
  const started = priceGeneration();
  if (loading && loading.generation === started) return loading.promise;
  const pending: Promise<MediaPriceSnapshot> = readPrices()
    .then((rates) => {
      const current = started === priceGeneration();
      const next = { rates, loadedAt: current ? Date.now() : 0 };
      if (current || !priceSnapshot()) keepPriceSnapshot(next);
      return next;
    })
    .finally(() => {
      if (loading?.promise === pending) loading = null;
    });
  loading = { promise: pending, generation: started };
  return pending;
}

async function mediaPrices(): Promise<ReadonlyMap<string, MediaRate[]>> {
  const snapshot = priceSnapshot();
  if (snapshot && snapshotFresh()) return snapshot.rates;
  try {
    return (await reload()).rates;
  } catch (err) {
    const stale = priceSnapshot();
    if (!stale) throw err;
    logger.warn("billing.media_price_stale", errorFields(err));
    return stale.rates;
  }
}

export async function operatorRates(alias: string): Promise<MediaRate[] | null> {
  return (await mediaPrices()).get(modelAlias(alias)) ?? null;
}

export async function operatorPriceMap(): Promise<ReadonlyMap<string, MediaRate[]>> {
  return mediaPrices();
}

export function forgetMediaPrices(): void {
  staleMediaPrices();
}
