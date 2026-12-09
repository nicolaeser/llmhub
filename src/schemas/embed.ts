import { z } from "zod";
import { EMBED_MAX_ORIGINS, EMBED_ORIGIN_MAX_LENGTH } from "@/lib/embed/origins";
import {
  EMBED_LOCALES,
  EMBED_METRICS,
  EMBED_PERIODS,
  EMBED_SIZES,
  EMBED_THEMES,
  EMBED_VISUALS,
} from "@/types/embed";

export const EMBED_TITLE_MAX = 80;
export const EMBED_MAX_DAYS = 366;

const idSchema = z.string().trim().min(1).max(64);

export const embedWidgetInputSchema = z.object({
  metric: z.enum(EMBED_METRICS),
  period: z.enum(EMBED_PERIODS),
  target: idSchema.nullable(),
  title: z.string().max(EMBED_TITLE_MAX),
  theme: z.enum(EMBED_THEMES),
  transparent: z.boolean(),
  locale: z.enum(EMBED_LOCALES),
  size: z.enum(EMBED_SIZES),
  visual: z.enum(EMBED_VISUALS),
  origins: z.array(z.string().max(EMBED_ORIGIN_MAX_LENGTH)).max(EMBED_MAX_ORIGINS),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
});

export const embedWidgetUpdateSchema = embedWidgetInputSchema.extend({ id: idSchema });

export const embedWidgetRefSchema = z.object({ id: idSchema });

export const embedWidgetEnabledSchema = z.object({ id: idSchema, enabled: z.boolean() });

export const embedPreviewSchema = embedWidgetInputSchema.omit({ origins: true, expiresAt: true });
