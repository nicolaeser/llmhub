import { modelAlias } from "@/lib/gateway/catalog/model-alias";
import type { MediaRate } from "@/types/media";

export const MEDIA_PRICE_TTL_MS = 30_000;

export type MediaPriceSnapshot = { rates: Map<string, MediaRate[]>; loadedAt: number };

const state: { snapshot: MediaPriceSnapshot | null; generation: number } = { snapshot: null, generation: 0 };

export function priceSnapshot(): MediaPriceSnapshot | null {
  return state.snapshot;
}

export function priceGeneration(): number {
  return state.generation;
}

export function keepPriceSnapshot(next: MediaPriceSnapshot): void {
  state.snapshot = next;
}

export function snapshotFresh(): boolean {
  const snapshot = state.snapshot;
  return Boolean(snapshot && snapshot.loadedAt > 0 && Date.now() - snapshot.loadedAt < MEDIA_PRICE_TTL_MS);
}

export function staleMediaPrices(): void {
  state.generation += 1;
  if (state.snapshot) state.snapshot = { ...state.snapshot, loadedAt: 0 };
}

export function cachedOperatorRates(alias: string): MediaRate[] | null | undefined {
  const snapshot = state.snapshot;
  if (!snapshot) return undefined;
  return snapshot.rates.get(modelAlias(alias)) ?? null;
}
