import { z } from "zod";
import { displayText } from "@/schemas/app/auth";
import { NOTIFICATION_CATEGORIES } from "@/types/notifications";

const cursor = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9_-]+$/);

export const notificationListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    before: cursor.optional(),
    after: cursor.optional(),
  })
  .strict()
  .refine((query) => !(query.before && query.after), { message: "use either before or after" });

export const notificationReadSchema = z
  .object({
    ids: z.array(z.string().trim().min(1).max(64)).min(1).max(500).optional(),
    all: z.literal(true).optional(),
  })
  .strict()
  .refine((body) => Boolean(body.ids) !== Boolean(body.all), { message: "send ids or all" });

export const notificationIdParamsSchema = z.object({ id: z.string().trim().min(1).max(64) }).strict();

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use HH:MM");

function validTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const thresholds = z
  .array(z.number().int().min(1).max(100))
  .min(1)
  .max(6)
  .refine((list) => new Set(list).size === list.length, "thresholds must differ")
  .nullable();

export const notificationSettingsSchema = z
  .object({
    quietHours: z
      .object({
        enabled: z.boolean(),
        start: clock,
        end: clock,
        timeZone: z.string().trim().min(1).max(64).refine(validTimeZone, "unknown time zone"),
      })
      .strict(),
    mutedUntil: z.iso.datetime({ offset: true }).nullable(),
    digest: z.enum(["off", "daily", "weekly"]),
    budgetThresholds: thresholds,
    limitThresholds: thresholds,
  })
  .strict();

const categoryPreference = z.object({ inApp: z.boolean(), push: z.boolean() }).strict();

export const notificationPreferencesSchema = z
  .object({
    categories: z.partialRecord(z.enum(NOTIFICATION_CATEGORIES), categoryPreference).optional(),
    settings: notificationSettingsSchema.partial().optional(),
  })
  .strict();

export const notificationMuteSchema = z.object({ minutes: z.number().int().min(15).max(1440) }).strict();

export const pushDeviceSchema = z
  .object({
    pushToken: z
      .string()
      .trim()
      .max(200)
      .regex(/^Expo(nent)?PushToken\[[A-Za-z0-9_-]{8,120}\]$/, "send an Expo push token"),
    locale: z.enum(["en", "de"]),
    registrationId: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/, "16 to 64 url-safe characters"),
    label: displayText(40),
  })
  .strict();
