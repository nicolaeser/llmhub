import { z } from "zod";

export const MEDIA_UNITS = ["image", "second", "character", "request", "input_token", "output_token"] as const;
export const MEDIA_TOKEN_KINDS = ["text", "image", "audio"] as const;
export const MEDIA_MATCH_KEYS = ["size", "quality", "resolution", "token"] as const;
export const MAX_MEDIA_RATES = 64;
export const MAX_MEDIA_PRICE = 10_000;

const matchValue = z.string().trim().min(1).max(40);

export const mediaRateMatchSchema = z
  .object({
    size: matchValue.optional(),
    quality: matchValue.optional(),
    resolution: matchValue.optional(),
    token: z.enum(MEDIA_TOKEN_KINDS).optional(),
  })
  .strict();

export const mediaRateSchema = z
  .object({
    unit: z.enum(MEDIA_UNITS),
    price: z.number().finite().min(0).max(MAX_MEDIA_PRICE),
    match: mediaRateMatchSchema.optional(),
  })
  .strict();

export function mediaRateKey(rate: { unit: string; match?: Record<string, string | undefined> }): string {
  const match = rate.match ?? {};
  return [rate.unit, ...MEDIA_MATCH_KEYS.map((key) => (match[key] ?? "").toLowerCase())].join("|");
}

export const mediaRatesSchema = z
  .array(mediaRateSchema)
  .min(1)
  .max(MAX_MEDIA_RATES)
  .superRefine((rates, ctx) => {
    const seen = new Set<string>();
    for (const [index, rate] of rates.entries()) {
      const key = mediaRateKey(rate);
      if (seen.has(key)) ctx.addIssue({ code: "custom", path: [index], message: "duplicate rate" });
      seen.add(key);
    }
  });
