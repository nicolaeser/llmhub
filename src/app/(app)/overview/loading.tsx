"use client";

import { Card, Skeleton } from "@heroui/react";
import { LayoutDashboard } from "lucide-react";
import { useTranslations } from "next-intl";
import { PageLoading } from "@/components/console/page-status";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { useConsoleScope } from "../_components/console-scope";
import { useConsoleUser } from "../_components/console-user";
import GatewayStats from "./_components/gateway-stats";

function UsageSkeleton() {
  return (
    <div className="grid gap-5 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <Card className="gap-4">
        <div className="flex flex-wrap justify-between gap-3">
          <div className="space-y-2">
            <Skeleton className="h-4 w-24 rounded-lg" />
            <Skeleton className="h-7 w-36 rounded-lg" />
          </div>
          <Skeleton className="h-8 w-56 max-w-full rounded-xl" />
        </div>
        <Skeleton className="h-48 w-full grow rounded-xl sm:h-52" />
        <div className="flex gap-5">
          <Skeleton className="h-10 w-1/4 rounded-lg" />
          <Skeleton className="h-10 w-1/3 rounded-lg" />
          <Skeleton className="ml-auto h-8 w-24 rounded-lg" />
        </div>
      </Card>
      <div className="grid gap-5 lg:grid-cols-2 xl:grid-cols-1">
        <Card className="gap-4">
          <Skeleton className="h-5 w-40 max-w-full rounded-lg" />
          <div className="flex items-center gap-5">
            <Skeleton className="size-27 shrink-0 rounded-full" />
            <div className="flex-1 space-y-3">
              <Skeleton className="h-4 w-full rounded-lg" />
              <Skeleton className="h-4 w-3/4 rounded-lg" />
            </div>
          </div>
        </Card>
        <Card>
          <Skeleton className="h-5 w-32 rounded-lg" />
          <Skeleton className="h-12 w-full rounded-xl" />
        </Card>
      </div>
    </div>
  );
}

export default function OverviewLoading() {
  const t = useTranslations("Overview");
  const { permissions } = useConsoleUser();
  const { kind } = useConsoleScope();
  const usage = hasPerm(permissions, PERMISSIONS.SPEND_READ);
  const keys = hasPerm(permissions, PERMISSIONS.KEYS_READ);
  const providers = kind === "platform" && hasPerm(permissions, PERMISSIONS.PROVIDERS_READ);

  return (
    <PageLoading
      icon={LayoutDashboard}
      title={t("title")}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Skeleton className="size-10 rounded-xl" />
          <Skeleton className="h-10 w-28 rounded-xl" />
          {usage ? <Skeleton className="h-10 w-32 rounded-xl" /> : null}
        </div>
      }
    >
      {usage ? (
        <>
          <GatewayStats loading={{ usage, keys, providers }} />
          <UsageSkeleton />
        </>
      ) : (
        <div className={keys || providers ? "grid gap-5 lg:grid-cols-2" : undefined}>
          <GatewayStats loading={{ usage, keys, providers }} />
          <Skeleton className="h-28 w-full rounded-xl" />
        </div>
      )}
      <Skeleton className="h-16 w-full rounded-xl" />
    </PageLoading>
  );
}
