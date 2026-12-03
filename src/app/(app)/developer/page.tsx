"use client";

import { useEffect } from "react";
import { Code2 } from "lucide-react";
import { useTranslations } from "next-intl";
import PageHeader from "@/components/console/page-header";
import PageStatus from "@/components/console/page-status";
import PageTabs from "@/components/console/page-tabs";
import { useRouter } from "@/i18n/routing";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { useActionData } from "@/lib/hooks/use-action-data";
import { useSearchString } from "@/lib/hooks/use-search-param";
import { loadDeveloperTabsAction } from "./_action";
import ApiTab from "./_components/api-tab";
import ConnectTab from "./_components/connect-tab";
import { movedConnectTarget } from "./_components/moved-connect";
import PlaygroundTab from "./_components/playground-tab";

const MCP_PAGE_PERMISSIONS = [PERMISSIONS.SETTINGS_READ, PERMISSIONS.MCP_READ, PERMISSIONS.MCP_CONNECT];

export default function DeveloperPage() {
  const t = useTranslations("Developer");
  const router = useRouter();
  const search = useSearchString();
  const moved = search === undefined ? null : movedConnectTarget(new URLSearchParams(search));
  const page = useActionData(loadDeveloperTabsAction);
  const granted = page.data;

  useEffect(() => {
    if (moved) router.replace(moved);
  }, [moved, router]);

  if (!granted || moved) {
    return <PageStatus icon={Code2} title={t("title")} subtitle={t("subtitle")} state={page} tabs layout="chat" />;
  }

  const canSeeMcp = MCP_PAGE_PERMISSIONS.some((permission) => granted.includes(permission));
  const tabs = [
    ...(granted.includes(PERMISSIONS.KEYS_READ)
      ? [{ id: "connect", label: t("tab", { tab: "connect" }), panel: <ConnectTab canSeeMcp={canSeeMcp} /> }]
      : []),
    ...(granted.includes(PERMISSIONS.PLAYGROUND_USE)
      ? [{ id: "playground", label: t("tab", { tab: "playground" }), panel: <PlaygroundTab /> }]
      : []),
    ...(granted.includes(PERMISSIONS.KEYS_READ)
      ? [{ id: "api", label: t("tab", { tab: "api" }), panel: <ApiTab canSeeMcp={canSeeMcp} /> }]
      : []),
  ];

  return (
    <div>
      <PageHeader icon={Code2} title={t("title")} subtitle={t("subtitle")} />
      <PageTabs label={t("title")} tabs={tabs} />
    </div>
  );
}
