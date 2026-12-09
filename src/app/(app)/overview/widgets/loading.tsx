"use client";

import { LayoutDashboard } from "lucide-react";
import { useTranslations } from "next-intl";
import { PageLoading } from "@/components/console/page-status";

export default function EmbedWidgetsLoading() {
  const t = useTranslations("Embed.page");
  return (
    <PageLoading
      icon={LayoutDashboard}
      back={{ href: "/overview", label: t("back") }}
      title={t("title")}
      subtitle={t("subtitle")}
      layout="table"
    />
  );
}
