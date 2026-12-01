import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import BrandMark from "@/components/brand/brand-mark";

export default function ConsentShell({ children }: { children: ReactNode }) {
  const t = useTranslations("Common");
  return (
    <main className="flex flex-1 flex-col items-center bg-background px-4 py-16 text-foreground">
      <div className="w-full max-w-lg space-y-6">
        <div className="flex items-center justify-center gap-2.5">
          <BrandMark size="md" />
          <span className="text-sm font-semibold tracking-tight">{t("appName")}</span>
        </div>
        {children}
      </div>
    </main>
  );
}
