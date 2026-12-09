import "server-only";
import { createFormatter, createTranslator, type Messages } from "next-intl";
import { getFormatter, getNow, getTranslations } from "next-intl/server";
import { formats } from "@/i18n/formats";
import { loadLocaleMessages } from "@/i18n/messages";
import type { DisplayContext, DisplayLocale } from "@/types/i18n";

export async function requestDisplay(): Promise<DisplayContext> {
  const [format, now] = await Promise.all([getFormatter(), getNow()]);
  return { translator: (namespace) => getTranslations(namespace), format, now };
}

export async function explicitDisplay(locale: DisplayLocale, timeZone: string): Promise<DisplayContext> {
  const messages = (await loadLocaleMessages(locale)) as Messages;
  const now = new Date();
  return {
    translator: async (namespace) => createTranslator({ locale, messages, formats, timeZone, now, namespace }),
    format: createFormatter({ locale, formats, timeZone, now }),
    now,
  };
}
