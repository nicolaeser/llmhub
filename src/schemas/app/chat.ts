import { z } from "zod";
import {
  chatAttachmentVariantSchema,
  chatCreateSchema,
  chatListSchema,
  chatPatchSchema,
  chatSendSchema,
} from "@/schemas/chat";
import { idParamsSchema } from "@/schemas/app/strict";

function withoutBlankValues(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== ""));
}

export const chatParamsSchema = idParamsSchema;

export const chatListQuerySchema = z.preprocess(withoutBlankValues, chatListSchema);

export const chatContentQuerySchema = chatAttachmentVariantSchema;

export const chatCreateBodySchema = chatCreateSchema;

export const chatPatchBodySchema = chatPatchSchema;

export const chatSendBodySchema = chatSendSchema;
