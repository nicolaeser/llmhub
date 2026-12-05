import { z } from "zod";
import {
  emergencyAccessSchema,
  roleTemplateKeySchema,
  roleUpdateSchema,
  roleWriteSchema,
  userAccessSchema,
  userCreateSchema,
  userPasswordSchema,
  userSecurityResetSchema,
} from "@/schemas/auth";
import { bodyOf } from "@/schemas/app/strict";

export const userCreateBodySchema = bodyOf(userCreateSchema);

export const userBlockedSchema = z.object({ blocked: z.boolean() }).strict();

export const userContentLoggingSchema = z.object({ enabled: z.boolean() }).strict();

export const emergencyAccessBodySchema = bodyOf(emergencyAccessSchema, ["userId"]);

export const userPasswordBodySchema = bodyOf(userPasswordSchema, ["userId"]);

export const userAccessBodySchema = bodyOf(userAccessSchema, ["userId"]);

export const userSecurityResetBodySchema = bodyOf(userSecurityResetSchema, ["userId"]);

export const roleCreateBodySchema = bodyOf(roleWriteSchema);

export const roleUpdateBodySchema = bodyOf(roleUpdateSchema);

export const roleResetSchema = z.object({ revision: z.number().int().min(0) }).strict();

export const roleTemplateParamsSchema = z.object({ key: roleTemplateKeySchema }).strict();
