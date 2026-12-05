import { z } from "zod";
import { cookieTimeZone } from "@/lib/utils/time-zone-cookie";
import { markupSchema } from "@/schemas/pricing";
import { bodyOf } from "@/schemas/app/strict";

const text = z.string().trim().max(200).optional();
const days = z.coerce.number().int().min(1).max(366).optional();

export const usageQuerySchema = z
  .object({
    days,
    model: text,
    teamId: text,
    orgId: text,
    projectId: text,
    memberId: text,
    keyId: text,
    userId: text,
    labelKey: text,
    labelValue: text,
  })
  .strict();

export const displaySchema = {
  locale: z.enum(["en", "de"]),
  timeZone: z
    .string()
    .max(64)
    .refine((value) => cookieTimeZone(value) !== null, "use an IANA time zone such as Europe/Berlin"),
};

export const usageExportQuerySchema = z
  .object({ days, model: text, labelKey: text, labelValue: text, ...displaySchema })
  .strict();

export const appMarkupSchema = bodyOf(markupSchema, ["id"]);
