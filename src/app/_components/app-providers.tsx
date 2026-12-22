"use client";

import type { ReactNode } from "react";
import { I18nProvider, RouterProvider, Toast } from "@heroui/react";
import { NextIntlClientProvider, useLocale } from "next-intl";
import { useRouter } from "@/i18n/routing";
import { ThemeProvider } from "next-themes";
import { useSelectedConsoleTimeZone } from "@/lib/hooks/use-console-time-zone";
import { useDocumentPalette } from "@/lib/hooks/use-palette";
import { navigateAppHref } from "@/lib/http/app-navigation";

export default function AppProviders({ children, nonce }: { children: ReactNode; nonce?: string }) {
  const router = useRouter();
  const locale = useLocale();
  const timeZone = useSelectedConsoleTimeZone();
  useDocumentPalette();

  return (
    <ThemeProvider attribute="class" defaultTheme="dark" enableSystem={false} disableTransitionOnChange nonce={nonce}>
      <RouterProvider
        navigate={(href) =>
          navigateAppHref(href, (path) => {
            void router.push(path);
          })
        }
      >
        <I18nProvider locale={locale}>
          <NextIntlClientProvider locale={locale} timeZone={timeZone}>
            <Toast.Provider />
            {children}
          </NextIntlClientProvider>
        </I18nProvider>
      </RouterProvider>
    </ThemeProvider>
  );
}
