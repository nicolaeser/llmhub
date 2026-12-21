import { z } from "zod";
import type { MediaUsageDays } from "@/lib/gateway/media/media-usage-report";

const USAGE_DAYS = { "1": 1, "7": 7, "14": 14, "30": 30, "90": 90 } as const satisfies Record<string, MediaUsageDays>;

export const mediaUsageQuerySchema = z
  .object({
    days: z
      .enum(["1", "7", "14", "30", "90"])
      .default("7")
      .transform((value) => USAGE_DAYS[value]),
  })
  .strict();

export const mediaRequestsQuerySchema = z
  .object({
    modality: z.enum(["image", "audio", "video"]).optional(),
    model: z.string().min(1).max(200).optional(),
    page: z.coerce.number().int().min(1).max(100_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();

export const mediaPriceBodySchema = z.object({ rates: z.unknown() }).strict();
