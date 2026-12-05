import { z } from "zod";
import { createKeySchema, keyPatchSchema } from "@/schemas/keys";
import { apiPauseSchema } from "@/schemas/management";
import { keyMcpAccessSchema } from "@/schemas/mcp";

export const keyParamsSchema = z.object({ id: z.string().trim().min(1).max(64) }).strict();

export const appKeyCreateSchema = createKeySchema.strict();

export const appKeyPatchSchema = keyPatchSchema;

export const appKeyPauseSchema = apiPauseSchema;

export const appKeyMcpAccessSchema = z.object({ servers: keyMcpAccessSchema.shape.servers }).strict();
