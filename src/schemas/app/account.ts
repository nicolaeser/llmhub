import { z } from "zod";
import { createManagementKeySchema } from "@/schemas/management";
import {
  changePasswordSchema,
  passkeyRemoveSchema,
  passkeyRenameSchema,
  stepUpSchema,
  totpCodeSchema,
} from "@/schemas/auth";
import { updaterActionSchema } from "@/schemas/updater";
import { bodyOf } from "@/schemas/app/strict";

export const accountPasswordSchema = bodyOf(changePasswordSchema);

export const stepUpBodySchema = bodyOf(stepUpSchema);

export const totpConfirmSchema = bodyOf(totpCodeSchema);

export const passkeyRenameBodySchema = bodyOf(passkeyRenameSchema, ["id"]);

export const passkeyRemoveBodySchema = bodyOf(passkeyRemoveSchema, ["id"]);

export const managementKeyCreateSchema = bodyOf(createManagementKeySchema);

export const autoUpdateSchema = z.object({ enabled: z.boolean() }).strict();

export const updaterCommandBodySchema = z.object({ action: updaterActionSchema }).strict();
