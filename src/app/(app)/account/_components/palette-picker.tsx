"use client";

import { useTranslations } from "next-intl";
import ChoiceCards from "@/components/console/choice-cards";
import { usePalette } from "@/lib/hooks/use-palette";
import { type Palette, PALETTES, writePaletteCookie } from "@/lib/utils/palette-cookie";

const MODES = ["light", "dark"] as const;

function PalettePreview({ palette }: { palette: Palette }) {
  return (
    <span aria-hidden className="grid grid-cols-2 gap-1.5">
      {MODES.map((mode) => (
        <span key={mode} data-theme={palette} className={`${mode} block rounded-lg bg-background p-1.5 shadow-surface`}>
          <span className="block space-y-1.5 rounded-md bg-surface p-2 shadow-surface">
            <span className="block h-1 w-3/4 rounded-full bg-foreground" />
            <span className="block h-1 w-1/2 rounded-full bg-muted" />
            <span className="block h-2.5 w-full rounded-sm bg-accent" />
          </span>
        </span>
      ))}
    </span>
  );
}

export default function PalettePicker() {
  const t = useTranslations("Account.preferences");
  const palette = usePalette();

  return (
    <ChoiceCards
      label={t("palette")}
      description={t("paletteHint")}
      value={palette}
      onChange={writePaletteCookie}
      options={PALETTES.map((id) => ({
        id,
        label: t("paletteName", { palette: id }),
        hint: t("paletteDescription", { palette: id }),
        preview: <PalettePreview palette={id} />,
      }))}
    />
  );
}
