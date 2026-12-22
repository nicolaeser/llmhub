"use client";

import { useEffect, useSyncExternalStore } from "react";
import { onPreferenceChange } from "@/lib/utils/preference-sync";
import { DEFAULT_PALETTE, type Palette, paletteFromCookieHeader } from "@/lib/utils/palette-cookie";

function subscribe(listener: () => void) {
  return onPreferenceChange("palette", listener);
}

function storedPalette(): Palette {
  return paletteFromCookieHeader(document.cookie);
}

export function usePalette(): Palette {
  return useSyncExternalStore(subscribe, storedPalette, () => DEFAULT_PALETTE);
}

export function useDocumentPalette() {
  useEffect(
    () =>
      subscribe(() => {
        document.documentElement.dataset.theme = storedPalette();
      }),
    [],
  );
}
