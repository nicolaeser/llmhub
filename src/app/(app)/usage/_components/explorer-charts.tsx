"use client";

import { Card } from "@heroui/react";
import { useFormatter, useTranslations } from "next-intl";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import ChartTooltip from "@/components/console/chart-tooltip";
import { EXPLORER_OTHER_ID } from "@/lib/usage/usage-query";
import type {
  ExplorerMetric,
  ExplorerSeriesKey,
  ExplorerSeriesMode,
  ExplorerSeriesPoint,
} from "@/types/usage";

const TICK = { fill: "var(--muted)", fontSize: 12 } as const;
const GRID = { stroke: "var(--separator)", strokeDasharray: "3 4", vertical: false as const };
const HOVER = { fill: "var(--accent)", fillOpacity: 0.06 } as const;
const GAP = { stroke: "var(--surface)", strokeWidth: 2 } as const;
const SHADES = [1, 0.82, 0.64, 0.48, 0.34, 0.22] as const;

function shortName(value: string): string {
  return value.length > 20 ? `${value.slice(0, 18)}…` : value;
}

function SeriesDot({ fill, opacity }: { fill: string; opacity: number }) {
  return (
    <svg aria-hidden viewBox="0 0 10 10" className="size-2.5 shrink-0">
      <circle cx="5" cy="5" r="5" fill={fill} fillOpacity={opacity} />
    </svg>
  );
}

export default function ExplorerCharts({
  title,
  metric,
  seriesMode,
  seriesKeys,
  series,
  labelOfSeriesKey,
  labelOfCategory,
}: {
  title: string;
  metric: ExplorerMetric;
  seriesMode: ExplorerSeriesMode;
  seriesKeys: ExplorerSeriesKey[];
  series: ExplorerSeriesPoint[];
  labelOfSeriesKey: (item: ExplorerSeriesKey) => string;
  labelOfCategory: (point: ExplorerSeriesPoint) => string;
}) {
  const t = useTranslations("Usage");
  const format = useFormatter();

  const empty = series.length === 0 || series.every((point) => point.total === 0);
  const baseHue = metric === "errors" ? "var(--danger)" : "var(--accent)";
  const isMoney = metric === "cost" || metric === "cacheSavings";

  const plottedSeries = seriesKeys.map((item, index) => {
    const isOther = item.id === EXPLORER_OTHER_ID;
    return {
      id: item.id,
      slot: `s${index}`,
      name: labelOfSeriesKey(item),
      fill: isOther ? "var(--muted)" : baseHue,
      opacity: isOther ? 0.72 : (SHADES[index] ?? SHADES[SHADES.length - 1]),
    };
  });

  const chartData = series.map((point) => {
    const entry: Record<string, string | number> = {
      key: point.key,
      label: seriesMode === "daily" ? point.key : labelOfCategory(point),
    };
    for (const item of plottedSeries) {
      entry[item.slot] = point.values[item.id] ?? 0;
    }
    return entry;
  });

  function formatDay(day: string): string {
    return format.dateTime(new Date(`${day}T00:00:00Z`), "utcDay");
  }

  function formatMetricValue(_dataKey: string, value: number): string {
    return isMoney ? format.number(value, "money") : format.number(value, "integer");
  }

  function formatAxisTick(value: number): string {
    return format.number(value, "axis");
  }

  const heightClass =
    seriesMode === "breakdown"
      ? series.length > 5
        ? "h-80"
        : "h-64"
      : "h-64";

  return (
    <Card className="mt-5 gap-4">
      <Card.Header className="flex-row flex-wrap items-center justify-between gap-3">
        <Card.Title>{title}</Card.Title>
        {!empty && plottedSeries.length > 0 ? (
          <ul className="flex flex-wrap gap-x-3 gap-y-1">
            {plottedSeries.map((item) => (
              <li key={item.slot} className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted">
                <SeriesDot fill={item.fill} opacity={item.opacity} />
                <span className="max-w-36 truncate">{item.name}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </Card.Header>
      {empty ? (
        <Card.Description>{t("explorer.chartEmpty")}</Card.Description>
      ) : (
        <div className={heightClass}>
          <ResponsiveContainer width="100%" height="100%">
            {seriesMode === "breakdown" ? (
              <BarChart
                layout="vertical"
                data={chartData}
                margin={{ top: 8, right: 16, left: 8, bottom: 8 }}
              >
                <CartesianGrid {...GRID} horizontal={false} vertical />
                <XAxis
                  type="number"
                  tick={TICK}
                  tickLine={false}
                  axisLine={false}
                  allowDecimals={isMoney}
                  tickFormatter={(value) => formatAxisTick(Number(value))}
                />
                <YAxis
                  type="category"
                  dataKey="label"
                  tick={TICK}
                  tickLine={false}
                  axisLine={false}
                  width={128}
                  tickFormatter={shortName}
                />
                <Tooltip
                  cursor={HOVER}
                  content={(props) => (
                    <ChartTooltip
                      active={props.active}
                      payload={props.payload}
                      labelText={typeof props.label === "string" ? props.label : undefined}
                      formatValue={formatMetricValue}
                    />
                  )}
                />
                {plottedSeries.map((item, index) => (
                  <Bar
                    key={item.slot}
                    dataKey={item.slot}
                    name={item.name}
                    stackId="explorer"
                    fill={item.fill}
                    fillOpacity={item.opacity}
                    maxBarSize={24}
                    radius={index === plottedSeries.length - 1 ? [0, 6, 6, 0] : [0, 0, 0, 0]}
                    {...GAP}
                  />
                ))}
              </BarChart>
            ) : (
              <BarChart
                data={chartData}
                margin={{ top: 8, right: 8, left: 4, bottom: 0 }}
                barCategoryGap="18%"
              >
                <CartesianGrid {...GRID} />
                <XAxis
                  dataKey="key"
                  tick={TICK}
                  tickLine={false}
                  axisLine={false}
                  minTickGap={24}
                  tickFormatter={formatDay}
                />
                <YAxis
                  tick={TICK}
                  tickLine={false}
                  axisLine={false}
                  width={52}
                  allowDecimals={isMoney}
                  tickCount={4}
                  tickFormatter={(value) => formatAxisTick(Number(value))}
                />
                <Tooltip
                  cursor={HOVER}
                  content={(props) => (
                    <ChartTooltip
                      active={props.active}
                      payload={props.payload}
                      labelText={props.label != null ? formatDay(String(props.label)) : undefined}
                      formatValue={formatMetricValue}
                    />
                  )}
                />
                {plottedSeries.map((item, index) => (
                  <Bar
                    key={item.slot}
                    dataKey={item.slot}
                    name={item.name}
                    stackId="explorer"
                    fill={item.fill}
                    fillOpacity={item.opacity}
                    maxBarSize={36}
                    radius={index === plottedSeries.length - 1 ? [4, 4, 0, 0] : [0, 0, 0, 0]}
                    {...GAP}
                  />
                ))}
              </BarChart>
            )}
          </ResponsiveContainer>
        </div>
      )}
    </Card>
  );
}
