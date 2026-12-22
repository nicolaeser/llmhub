import { notifyPreferenceChange } from "@/lib/utils/preference-sync";

export const PALETTE_COOKIE = "llmhub_palette";

export const PALETTES = ["indigo", "lagoon", "orchid", "paper", "graphite"] as const;

export type Palette = (typeof PALETTES)[number];

export const DEFAULT_PALETTE: Palette = "indigo";

const MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

export function paletteOf(value: string | undefined): Palette {
  return PALETTES.find((palette) => palette === value) ?? DEFAULT_PALETTE;
}

export function paletteFromCookieHeader(header: string): Palette {
  for (const pair of header.split(/;\s*/)) {
    const split = pair.indexOf("=");
    if (split === -1 || pair.slice(0, split) !== PALETTE_COOKIE) continue;
    return paletteOf(pair.slice(split + 1));
  }
  return DEFAULT_PALETTE;
}

export function writePaletteCookie(palette: Palette) {
  const secure = window.location.protocol === "https:" ? "; secure" : "";
  document.cookie = `${PALETTE_COOKIE}=${palette}; path=/; max-age=${MAX_AGE_SECONDS}; samesite=lax${secure}`;
  notifyPreferenceChange("palette");
}
