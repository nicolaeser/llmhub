"use client";

import { Activity, ChartNoAxesCombined, CircleCheck, Coins, Timer, Wallet } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import StatCard from "@/components/console/stat-card";
import type { ConnectStats } from "@/types/connect";
import ConnectStatsBreakdown from "./connect-stats-breakdown";
import ConnectStatsChart from "./connect-stats-chart";
import { connectionBreakdown, dayDate, modelBreakdown, successRate, successTone, type StatsDirection } from "./connect-stats-view";

export default function ConnectStatsFigures({
  stats,
  direction,
  labels,
}: {
  stats: ConnectStats;
  direction: StatsDirection;
  labels: ReadonlyMap<string, string>;
}) {
  const t = useTranslations("HubConnect.stats");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  const side = stats[direction];
  const { totals, daily, days } = side;
  const rate = successRate(totals);
  const latency = totals.avgLatencyMs;
  const compared = side.connections.length > 1;

  return (
    <div className="space-y-3">
      <p role="status" className="text-sm text-muted">
        {t("scope", { direction, range: format.dateTimeRange(dayDate(side.from), dayDate(side.to), "utcDate") })}
        {days < stats.range ? ` ${t("coverage", { days })}` : null}
      </p>
      {totals.requests === 0 ? (
        <EmptyState icon={ChartNoAxesCombined} title={t("empty", { days })} description={t("emptyHint", { direction })} />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatCard
              icon={Activity}
              label={t("metrics", { metric: "requests" })}
              value={totals.requests}
              hint={rate === null ? t("successOnly") : latency === null ? undefined : t("latencyHint", { ms: latency })}
            />
            <StatCard
              icon={Coins}
              label={t("metrics", { metric: "tokens" })}
              value={totals.promptTokens + totals.completionTokens}
              format="compact"
              hint={t("tokenSplit", { input: totals.promptTokens, output: totals.completionTokens })}
            />
            <StatCard icon={Wallet} label={t("cost")} value={totals.cost} format="money" hint={t("costHint")} />
            {rate === null ? (
              <StatCard
                icon={Timer}
                tone="neutral"
                label={t("latency")}
                value={latency === null ? tCommon("none") : t("latencyValue", { ms: latency })}
              />
            ) : (
              <StatCard
                icon={CircleCheck}
                tone={successTone(rate)}
                label={t("successRate")}
                value={rate}
                format="percent"
                hint={totals.rateLimited === null ? undefined : t("rateLimited", { count: totals.rateLimited })}
              />
            )}
          </div>
          <ConnectStatsChart daily={daily} />
          <div className={`grid grid-cols-1 items-start gap-3 ${compared ? "lg:grid-cols-2" : ""}`}>
            {compared ? (
              <ConnectStatsBreakdown
                title={t("byConnection")}
                breakdown={connectionBreakdown(side, labels)}
                labelOf={(id) => labels.get(id) ?? id}
                restLabel={(count) => t("otherConnections", { count })}
                wide={false}
              />
            ) : null}
            <ConnectStatsBreakdown
              title={t("byModel")}
              breakdown={modelBreakdown(side)}
              labelOf={(id) => id || tCommon("none")}
              restLabel={(count) => t("otherModels", { count })}
              wide={!compared}
            />
          </div>
        </>
      )}
    </div>
  );
}
