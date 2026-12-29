import { z } from "zod";
import {
  CHAT_MAX_ATTACHMENTS,
  CHAT_MAX_ID,
  CHAT_MAX_MESSAGE_CHARS,
  CHAT_MAX_MODEL_ID,
  CHAT_MAX_QUERY,
  CHAT_MAX_SELECTED,
  CHAT_MAX_SYSTEM_CHARS,
  CHAT_MAX_TITLE,
  CHAT_REASONING_LEVELS,
} from "@/lib/chat/constants";

const id = z.string().trim().min(1).max(CHAT_MAX_ID);
const idList = z.array(id).max(CHAT_MAX_SELECTED);
const model = z.string().trim().min(1).max(CHAT_MAX_MODEL_ID);
const title = z.string().trim().min(1).max(CHAT_MAX_TITLE);

export const chatSettingsSchema = z
  .object({
    system: z.string().max(CHAT_MAX_SYSTEM_CHARS).optional(),
    serverIds: idList.optional(),
    knowledgeIds: idList.optional(),
    imageGeneration: z.boolean().optional(),
    reasoning: z.enum(CHAT_REASONING_LEVELS).optional(),
  })
  .strict();

export const chatCreateSchema = z
  .object({
    model,
    settings: chatSettingsSchema.optional(),
    title: title.optional(),
  })
  .strict();

export const chatPatchSchema = z
  .object({
    title: title.optional(),
    pinned: z.boolean().optional(),
    model: model.optional(),
    settings: chatSettingsSchema.optional(),
  })
  .strict();

export const chatSendSchema = z
  .object({
    text: z.string().max(CHAT_MAX_MESSAGE_CHARS),
    attachmentIds: z.array(id).max(CHAT_MAX_ATTACHMENTS).optional(),
    model: model.optional(),
    settings: chatSettingsSchema.optional(),
    retryOf: id.optional(),
    editOf: id.optional(),
  })
  .strict()
  .refine((body) => !(body.retryOf && body.editOf), { message: "use either retryOf or editOf", path: ["retryOf"] })
  .refine((body) => Boolean(body.retryOf) || body.text.trim().length > 0 || Boolean(body.attachmentIds?.length), {
    message: "a message needs text or an attachment",
    path: ["text"],
  });

export const chatListSchema = z
  .object({
    cursor: z.string().trim().min(1).max(400).optional(),
    q: z.string().trim().max(CHAT_MAX_QUERY).optional(),
  })
  .strict();

export const chatAttachmentVariantSchema = z.object({ variant: z.enum(["thumb"]).optional() }).strict();
