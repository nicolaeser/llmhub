import { z } from "zod";
import { hostedSessionSchema, hostedSpecFieldsSchema } from "@/schemas/mcp";

export const VERIFY_MAX_CALLS = 25;

export const OPENAPI_EXPORT_FORMATS = ["json", "yaml"] as const;

const ref = z.string().trim().min(1).max(64);

export const mcpVerifyOptionsSchema = z
  .object({
    instanceId: ref.nullable().default(null),
    allowReadPosts: z.boolean().default(false),
  })
  .strict();

export const mcpVerifySchema = mcpVerifyOptionsSchema.extend({ serverId: ref }).strict();

export const mcpHostedToolsSchema = z.object({ serverId: ref }).strict();

export const openApiExportQuerySchema = z.object({ format: z.enum(OPENAPI_EXPORT_FORMATS).default("json") }).strict();

export const mcpHostedConnectionOptionsSchema = z
  .object({
    headers: hostedSpecFieldsSchema.shape.headers.unwrap().default({}),
    session: hostedSessionSchema.nullable().default(null),
  })
  .strict();

export const mcpHostedConnectionSchema = mcpHostedConnectionOptionsSchema.extend({ serverId: ref }).strict();
