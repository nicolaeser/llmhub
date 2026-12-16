import { mediaRatesSchema, MEDIA_MATCH_KEYS } from "@/schemas/media";
import type { MediaChargeLine, MediaMeasure, MediaQuantity, MediaRate, MediaRateMatch } from "@/types/media";

const COST_DIGITS = 1e10;

function folded(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function matchKeys(match: MediaRateMatch | undefined): (keyof MediaRateMatch)[] {
  return MEDIA_MATCH_KEYS.filter((key) => folded(match?.[key]) !== "");
}

function applies(rate: MediaRate, quantity: MediaQuantity): boolean {
  if (rate.unit !== quantity.unit) return false;
  return matchKeys(rate.match).every((key) => folded(rate.match?.[key]) === folded(quantity.match?.[key]));
}

export function rateFor(quantity: MediaQuantity, rates: readonly MediaRate[]): MediaRate | null {
  let best: MediaRate | null = null;
  let bestKeys = -1;
  for (const rate of rates) {
    if (!applies(rate, quantity)) continue;
    const keys = matchKeys(rate.match).length;
    if (keys > bestKeys) {
      best = rate;
      bestKeys = keys;
    }
  }
  return best;
}

function roundCost(value: number): number {
  return Math.round(value * COST_DIGITS) / COST_DIGITS;
}

function cleanMatch(match: MediaRateMatch | undefined): MediaRateMatch | undefined {
  if (!match) return undefined;
  const kept: MediaRateMatch = {
    ...(match.size ? { size: match.size } : {}),
    ...(match.quality ? { quality: match.quality } : {}),
    ...(match.resolution ? { resolution: match.resolution } : {}),
    ...(match.token ? { token: match.token } : {}),
  };
  return Object.keys(kept).length ? kept : undefined;
}

export function pricedMeasure(
  measure: MediaMeasure,
  rates: readonly MediaRate[],
): { lines: MediaChargeLine[]; total: number; matched: boolean } {
  let matched = false;
  const lines = measure.quantities
    .filter((quantity) => Number.isFinite(quantity.quantity) && quantity.quantity > 0)
    .map((quantity): MediaChargeLine => {
      const rate = rateFor(quantity, rates);
      if (rate) matched = true;
      const price = rate?.price ?? 0;
      const match = cleanMatch(quantity.match);
      return {
        unit: quantity.unit,
        quantity: quantity.quantity,
        price,
        cost: roundCost(quantity.quantity * price),
        ...(match ? { match } : {}),
      };
    });
  return { lines, total: roundCost(lines.reduce((sum, line) => sum + line.cost, 0)), matched };
}

export function priceMeasure(measure: MediaMeasure, rates: readonly MediaRate[]): { lines: MediaChargeLine[]; total: number } {
  const { lines, total } = pricedMeasure(measure, rates);
  return { lines, total };
}

export function normalizeRates(input: unknown): MediaRate[] {
  const parsed = mediaRatesSchema.parse(input);
  return parsed.map((rate) => {
    const match = cleanMatch(rate.match);
    return { unit: rate.unit, price: rate.price, ...(match ? { match } : {}) };
  });
}

export function storedRates(value: unknown): MediaRate[] | null {
  const parsed = mediaRatesSchema.safeParse(value);
  return parsed.success ? normalizeRates(parsed.data) : null;
}

export function withSpecDefaults(measure: MediaMeasure, defaults: MediaRateMatch): MediaMeasure {
  const fill = (["size", "quality", "resolution"] as const).filter((key) => Boolean(defaults[key]));
  if (!fill.length) return measure;
  return {
    ...measure,
    quantities: measure.quantities.map((quantity) => {
      if (quantity.unit === "input_token" || quantity.unit === "output_token" || quantity.unit === "request") return quantity;
      const match = { ...quantity.match };
      for (const key of fill) if (!match[key]) match[key] = defaults[key];
      return { ...quantity, match };
    }),
  };
}
