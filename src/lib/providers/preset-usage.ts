import "server-only";

import db from "@/lib/db/prisma";
import { asStringArray } from "@/lib/gateway/core";
import type { ProviderPresetUsage } from "@/types/providers";

export async function providerPresetUsage(): Promise<ProviderPresetUsage> {
  const presets = await db.orm.public.ModelTemplate.select("name", "providerIds")
    .orderBy((preset) => preset.name.asc())
    .all();

  const usage: ProviderPresetUsage = {};
  for (const preset of presets) {
    for (const id of new Set(asStringArray(preset.providerIds))) {
      usage[id] = [...(usage[id] ?? []), preset.name];
    }
  }
  return usage;
}
