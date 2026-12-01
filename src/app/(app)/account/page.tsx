"use client";

import { useEffect } from "react";
import { Avatar, Card, Chip } from "@heroui/react";
import { CircleUser } from "lucide-react";
import { useTranslations } from "next-intl";
import PageHeader from "@/components/console/page-header";
import PageTabs from "@/components/console/page-tabs";
import { LoadError, PageLoading } from "@/components/console/page-status";
import { CardSkeleton } from "@/components/console/skeletons";
import { useActionData } from "@/lib/hooks/use-action-data";
import { isActionFail } from "@/lib/http/action-result";
import { useRoleName } from "@/components/security/use-role-name";
import PasswordCard from "./_components/password-card";
import TwoFactorCard from "./_components/two-factor-card";
import PasskeysCard from "./_components/passkeys-card";
import SessionsCard from "./_components/sessions-card";
import ActivityCard from "./_components/activity-card";
import CredentialsAlert from "./_components/credentials-alert";
import ManagementKeysCard from "./_components/management-keys-card";
import PreferencesCard from "./_components/preferences-card";
import ConnectedAppsCard from "./_components/connected-apps-card";
import { loadConnectedAppsAction, loadManagementKeysAction, loadSecurityOverviewAction } from "./_action";

export default function AccountPage() {
  const t = useTranslations("Account");
  const roleName = useRoleName();
  const page = useActionData(loadSecurityOverviewAction);
  const keys = useActionData(loadManagementKeysAction);
  const apps = useActionData(loadConnectedAppsAction);
  const { data: overview, setData: setOverview } = page;
  const { data: managementKeys, setData: setManagementKeys } = keys;

  useEffect(() => {
    let active = true;
    function refresh() {
      if (document.visibilityState !== "visible") return;
      loadSecurityOverviewAction().then((result) => {
        if (active && !isActionFail(result)) setOverview(result);
      });
    }
    const timer = setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [setOverview]);

  const managementPanel = managementKeys ? (
    <ManagementKeysCard payload={managementKeys} onChange={setManagementKeys} />
  ) : keys.error ? (
    <LoadError state={keys} />
  ) : (
    <div aria-busy="true">
      <CardSkeleton lines={3} />
    </div>
  );
  const appsPanel = apps.data ? (
    <div className="max-w-3xl">
      <ConnectedAppsCard grants={apps.data.grants} onChange={(grants) => apps.setData({ grants })} />
    </div>
  ) : apps.error ? (
    <LoadError state={apps} />
  ) : (
    <div aria-busy="true">
      <CardSkeleton lines={3} />
    </div>
  );
  const showManagement = !managementKeys || managementKeys.grantable.length > 0 || managementKeys.keys.length > 0;

  return (
    <div>
      <PageHeader icon={CircleUser} title={t("title")} subtitle={t("subtitle")} />
      {page.error && !overview ? (
        <LoadError state={page} />
      ) : !overview ? (
        <PageLoading layout="columns" tabs />
      ) : (
        <div className="space-y-5">
          <Card className="flex-row flex-wrap items-center gap-4">
            <Avatar color="accent" variant="soft">
              <Avatar.Fallback>{overview.user.username.slice(0, 2).toUpperCase()}</Avatar.Fallback>
            </Avatar>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-foreground">{overview.user.username}</p>
              <p className="truncate text-sm text-muted">{overview.user.email}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {overview.user.isOwner ? (
                <Chip size="sm" variant="soft" color="accent">
                  {t("owner")}
                </Chip>
              ) : null}
              <Chip size="sm" variant="soft">
                {roleName(
                  overview.user.roleName || overview.user.roleTemplateKey
                    ? { name: overview.user.roleName, templateKey: overview.user.roleTemplateKey }
                    : null,
                )}
              </Chip>
            </div>
          </Card>
          <CredentialsAlert credentials={overview.credentials} onChange={setOverview} />
          <PageTabs
            label={t("title")}
            tabs={[
              {
                id: "security",
                label: t("tabs", { tab: "security" }),
                panel: (
                  <div className="grid items-start gap-5 xl:grid-cols-2">
                    <div className="space-y-5">
                      <TwoFactorCard twoFactor={overview.twoFactor} onChange={setOverview} />
                      <PasswordCard changedAt={overview.password.changedAt} onChange={setOverview} />
                    </div>
                    <PasskeysCard
                      passkeys={overview.passkeys}
                      available={overview.passkeysAvailable}
                      onChange={setOverview}
                    />
                  </div>
                ),
              },
              {
                id: "sessions",
                label: t("tabs", { tab: "sessions" }),
                panel: (
                  <div className="grid items-start gap-5 xl:grid-cols-2">
                    <SessionsCard sessions={overview.sessions} onChange={setOverview} />
                    <ActivityCard events={overview.events} />
                  </div>
                ),
              },
              ...(showManagement ? [{ id: "keys", label: t("tabs", { tab: "keys" }), panel: managementPanel }] : []),
              { id: "apps", label: t("tabs", { tab: "apps" }), panel: appsPanel },
              {
                id: "preferences",
                label: t("tabs", { tab: "preferences" }),
                panel: (
                  <div className="max-w-2xl">
                    <PreferencesCard />
                  </div>
                ),
              },
            ]}
          />
        </div>
      )}
    </div>
  );
}
