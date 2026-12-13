"use client";

import { useEffect } from "react";
import { Button, buttonVariants, Spinner, Tooltip } from "@heroui/react";
import { AppWindow, LayoutDashboard, Radio, RefreshCw } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import PageHeader from "@/components/console/page-header";
import PageStatus, { LoadError } from "@/components/console/page-status";
import { Link } from "@/i18n/routing";
import { liveOverview } from "@/lib/console/overview-view";
import { useLiveConnected, useLiveTopic } from "@/lib/hooks/use-live";
import { useActionData } from "@/lib/hooks/use-action-data";
import { recordFallbackPoll } from "@/lib/updates/live-client";
import { loadOverviewAction } from "./_action";
import ActivityChart from "./_components/activity-chart";
import AttentionList from "./_components/attention-list";
import ConceptCards from "./_components/concept-cards";
import GatewayStats from "./_components/gateway-stats";
import RequestOutcomes from "./_components/request-outcomes";
import SetupChecklist from "./_components/setup-checklist";
import UpdateStatus from "./_components/update-status";

const FALLBACK_POLL_MS = 30_000;

export default function OverviewPage() {
  const t = useTranslations("Overview");
  const tCommon = useTranslations("Common");
  const tEmbed = useTranslations("Embed");
  const format = useFormatter();
  const state = useActionData(loadOverviewAction);
  const { data: seed, pending, reload } = state;
  const usage = useLiveTopic("usage");
  const connected = useLiveConnected();
  const data = seed && liveOverview(seed, usage);
  const day = seed?.daily?.at(-1)?.day;
  const polling = Boolean(day && (!connected || !usage));
  const rollover = Boolean(day && usage && usage.day > day && usage.at > (seed?.at ?? 0));

  useEffect(() => {
    if (pending || (!polling && !rollover)) return;
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      if (polling) recordFallbackPoll("overview");
      reload();
    };
    const timer = setTimeout(refresh, rollover && !state.error ? 0 : FALLBACK_POLL_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [pending, polling, rollover, state.error, reload]);

  if (!data) {
    return (
      <PageStatus
        icon={LayoutDashboard}
        title={t("title")}
        subtitle={t("subtitle")}
        state={state}
        stats={4}
        layout="dashboard"
      />
    );
  }

  const setup = data.steps.length ? <SetupChecklist steps={data.steps} /> : null;
  const needsSetup = data.steps.some((step) => !step.done);
  const stats = <GatewayStats data={data} />;
  const attention = <AttentionList data={data} />;
  const outcomes = data.today && data.today.requests > 0 ? (
    <RequestOutcomes today={data.today} logsHref={data.logsHref} />
  ) : null;
  const when = format.dateTime(data.at, {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  });

  return (
    <div>
      <PageHeader
        icon={LayoutDashboard}
        title={t("title")}
        subtitle={
          <span role="status">
            {t("updated", { when })} {polling && t("polling", { seconds: FALLBACK_POLL_MS / 1000 })}
          </span>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Tooltip delay={300} closeDelay={0}>
              <Button
                variant="secondary"
                isIconOnly
                aria-label={tCommon("refresh")}
                isPending={state.pending}
                onPress={state.reload}
              >
                {({ isPending }) => isPending ? <Spinner color="current" size="sm" /> : <RefreshCw size={16} aria-hidden />}
              </Button>
              <Tooltip.Content placement="bottom">{tCommon("refresh")}</Tooltip.Content>
            </Tooltip>
            {data.canEmbed ? (
              <Link href="/overview/widgets" className={buttonVariants({ variant: "secondary" })}>
                <AppWindow size={16} aria-hidden />
                <span className="sm:hidden">{t("widgets")}</span>
                <span className="hidden sm:inline">{tEmbed("page.open")}</span>
              </Link>
            ) : null}
            {data.logsHref && !needsSetup ? (
              <Link href={`${data.logsHref}?tab=live`} className={buttonVariants()}>
                <Radio size={16} aria-hidden />
                {t("live")}
              </Link>
            ) : null}
          </div>
        }
      />
      <div className="space-y-5">
        <LoadError state={state} />
        <UpdateStatus />
        {needsSetup ? setup : null}
        {data.daily && data.week ? (
          <>
            {stats}
            <div className="grid gap-5 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
              <ActivityChart daily={data.daily} week={data.week} usageHref={data.usageHref} />
              <div className={outcomes ? "grid min-w-0 gap-5 lg:grid-cols-2 xl:grid-cols-1" : "grid min-w-0"}>
                {outcomes}
                {attention}
              </div>
            </div>
          </>
        ) : (
          <div className={data.keys || data.providers ? "grid gap-5 lg:grid-cols-2" : undefined}>
            {stats}
            {attention}
          </div>
        )}
        <ConceptCards concepts={data.concepts} />
        {!needsSetup ? setup : null}
      </div>
    </div>
  );
}
