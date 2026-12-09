import { z } from "zod";

export const searchQuerySchema = z
  .object({
    q: z.string().trim().min(2).max(80),
    limit: z.coerce.number().int().min(1).max(20).default(5),
  })
  .strict();

export const liveTopicsQuerySchema = z.object({ topics: z.string().trim().max(200).optional() }).strict();
