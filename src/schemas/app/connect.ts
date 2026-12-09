import { z } from "zod";
import {
  connectJoinSchema,
  connectLinkUpdateSchema,
  connectShareCreateSchema,
  connectShareTokenSchema,
  connectShareUpdateSchema,
} from "@/schemas/connect";
import { bodyOf } from "@/schemas/app/strict";

export const connectShareCreateBodySchema = bodyOf(connectShareCreateSchema);

export const connectShareUpdateBodySchema = bodyOf(connectShareUpdateSchema, ["id"]);

export const connectShareRenewBodySchema = bodyOf(connectShareTokenSchema, ["id"]);

export const connectJoinBodySchema = bodyOf(connectJoinSchema);

export const connectLinkRenameBodySchema = bodyOf(connectLinkUpdateSchema, ["id"]);

export const connectLinkLoggingBodySchema = z
  .object({
    requireNoLogging: z.boolean().optional(),
    requireNoPii: z.boolean().optional(),
  })
  .strict()
  .refine((data) => data.requireNoLogging !== undefined || data.requireNoPii !== undefined, {
    message: "requireNoLogging or requireNoPii is required",
  });

export const connectEmptySchema = z.object({}).strict();
