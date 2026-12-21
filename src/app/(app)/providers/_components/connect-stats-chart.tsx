"use client";

import { useId, useState } from "react";
import { Card } from "@heroui/react";
import { useFormatter, useTranslations } from "next-intl";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import ChartTooltip from "@/components/console/chart-tooltip";
import type { NumberFormatName } from "@/i18n/formats";
import type { ConnectStatsDay } from "@/types/connect";
import ConnectStatsToggle from "./connect-stats-toggle";
import { dailySummary, dayDate, STATS_METRICS, type StatsMetric } from "./connect-stats-view";

const TICK = { fill: "var(--muted)", fontSize: 12 } as const;
const DOT = { fill: "var(--accent)", stroke: "var(--surface)", strokeWidth: 2 } as const;
const DOTTED_DAYS = 7;
const VALUE_FORMAT = { requests: "integer", tokens: "integer", cost: "money" } as const satisfies Record<StatsMetric, NumberFormatName>;
const SUMMARY_FORMAT = { requests: "factor", tokens: "compact", cost: "money" } as const satisfies Record<StatsMetric, NumberFormatName>;

export default function ConnectStatsChart({ daily }: { daily: ConnectStatsDay[] }) {
  const t = useTranslations("HubConnect.stats");
  const format = useFormatter();
  const fillId = useId();
  const [metric, setMetric] = useState<StatsMetric>("requests");
  const summary = dailySummary(daily, metric);
  const label = t("metrics", { metric });

  return (
    <Card render={(props) => <section {...props} />} aria-label={t("daily")} className="@container min-w-0 gap-4">
      <Card.Header className="items-start justify-between gap-3 @md:flex-row">
        <div className="min-w-0 space-y-1">
          <Card.Title>{t("daily")}</Card.Title>
          <p role="status" className="text-sm break-words text-muted tabular-nums">
            {summary
              ? t("dailySummary", {
                  average: format.number(summary.average, SUMMARY_FORMAT[metric]),
                  day: format.dateTime(dayDate(summary.day), "utcDay"),
                  peak: format.number(summary.peak, SUMMARY_FORMAT[metric]),
                })
              : t("dailyNone")}
          </p>
        </div>
        <ConnectStatsToggle
          label={t("metric")}
          options={STATS_METRICS}
          selected={metric}
          labelOf={(option) => t("metrics", { metric: option })}
          onSelect={setMetric}
        />
      </Card.Header>
      <div className="h-48 min-w-0 sm:h-52">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={daily} aria-label={t("chart", { metric: label })} margin={{ top: 8, right: 16, left: 0, bottom: 0 }}>
            <defs>
              <linearGradient id={fillId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--accent)" stopOpacity={0.34} />
                <stop offset="100%" stopColor="var(--accent)" stopOpacity={0.02} />
              </linearGradient>
            </defs>
            <CartesianGrid stroke="var(--separator)" strokeDasharray="3 4" vertical={false} />
            <XAxis
              dataKey="day"
              tick={TICK}
              tickLine={false}
              axisLine={false}
              tickMargin={10}
              minTickGap={24}
              tickFormatter={(day) => format.dateTime(dayDate(String(day)), "utcDay")}
            />
            <YAxis
              tick={TICK}
              tickLine={false}
              axisLine={false}
              width="auto"
              tickCount={5}
              allowDecimals={metric === "cost"}
              tickFormatter={(value) => format.number(Number(value), "axis")}
            />
            <Tooltip
              isAnimationActive={false}
              cursor={{ stroke: "var(--accent)", strokeOpacity: 0.4, strokeDasharray: "4 4" }}
              content={({ active, payload, label: day }) => (
                <div role="status">
                  <ChartTooltip
                    active={active}
                    payload={payload}
                    labelText={typeof day === "string" ? format.dateTime(dayDate(day), "utcDate") : undefined}
                    formatValue={(_, value) => format.number(value, VALUE_FORMAT[metric])}
                  />
                </div>
              )}
            />
            <Area
              type="monotone"
              dataKey={metric}
              name={label}
              stroke="var(--accent)"
              strokeWidth={2.5}
              fill={`url(#${fillId})`}
              dot={daily.length <= DOTTED_DAYS ? { ...DOT, r: 4 } : false}
              activeDot={{ ...DOT, r: 6 }}
              isAnimationActive={false}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </Card>
  );
}
