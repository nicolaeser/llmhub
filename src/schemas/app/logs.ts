import { z } from "zod";
import { displaySchema } from "@/schemas/app/usage";

const text = (max: number) => z.string().max(max).optional();
const page = z.coerce.number().int().min(1).max(100_000).optional();
const pageSize = z.coerce.number().int().min(10).max(100).optional();

export const logFilterFields = {
  model: text(200),
  requestedModel: text(200),
  status: text(3),
  endpoint: text(200),
  keyId: text(64),
  userId: text(64),
  label: text(200),
  session: text(512),
  pii: z.enum(["true", "false", "1", "0"]).optional(),
  from: text(32),
  to: text(32),
};

export const logListQuerySchema = z.object({ page, pageSize, ...logFilterFields }).strict();

export const newLogsQuerySchema = z.object({ since: z.string().min(1).max(40), ...logFilterFields }).strict();

export const keyUsageQuerySchema = z.object({ keyId: z.string().trim().min(1).max(64) }).strict();

export const logExportQuerySchema = z
  .object({
    kind: z.enum(["requests", "sessions", "spend", "audit"]).optional(),
    format: z.enum(["csv", "jsonl"]).optional(),
    ...logFilterFields,
  })
  .strict();

export const logDetailExportQuerySchema = z
  .object({
    format: z.enum(["pdf", "md", "json"]).default("pdf"),
    locale: displaySchema.locale.optional(),
    timeZone: displaySchema.timeZone.optional(),
  })
  .strict()
  .refine((query) => query.format === "json" || (query.locale && query.timeZone), {
    message: "pdf and md exports need locale and timeZone",
    path: ["locale"],
  });

export const attachmentParamsSchema = z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

export const logSessionListQuerySchema = z
  .object({
    page,
    pageSize,
    sort: z.enum(["recent", "cost", "requests"]).optional(),
    direction: z.enum(["asc", "desc"]).optional(),
    ...logFilterFields,
  })
  .strict();

export const logSessionParamsSchema = z.object({ sessionId: z.string().min(1).max(512) }).strict();

export const logSessionQuerySchema = z
  .object({ keyId: z.string().max(64).default(""), userId: z.string().max(64).default(""), page })
  .strict();

export const logSessionChatQuerySchema = z
  .object({ keyId: z.string().max(64).default(""), userId: z.string().max(64).default("") })
  .strict();

export const liveLogsQuerySchema = z.object({ since: z.string().min(1).max(40).optional(), ...logFilterFields }).strict();
