import { z } from "zod";

export const playgroundChatSchema = z.looseObject({
  model: z.string().trim().min(1).max(200),
  messages: z.array(z.unknown()).min(1).max(10_000),
});

export const apiTrySchema = z
  .object({
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
    path: z.string().trim().min(1).max(500),
    params: z.record(z.string().max(64), z.string().max(500)).optional(),
    body: z.string().max(256_000).optional(),
    format: z.enum(["openai", "anthropic"]).optional(),
  })
  .strict();
