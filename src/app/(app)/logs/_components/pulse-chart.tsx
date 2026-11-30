"use client";

import { Card } from "@heroui/react";
import { useFormatter, useTranslations } from "next-intl";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import ChartTooltip from "@/components/console/chart-tooltip";
import { PULSE_WINDOW_MINUTES } from "@/lib/gateway/request-logs/log-pulse-view";
import type { LogPulseMinute } from "@/types/logs";

const TICK = { fill: "var(--muted)", fontSize: 12 } as const;
const GRID = { stroke: "var(--separator)", strokeDasharray: "3 4", vertical: false as const };
const HOVER = { fill: "var(--accent)", fillOpacity: 0.06 } as const;
const GAP = { stroke: "var(--surface)", strokeWidth: 2 } as const;
const MINUTE = { hour: "2-digit", minute: "2-digit" } as const;
const SERIES = [
  { id: "ok", fill: "var(--accent)", dot: "bg-accent" },
  { id: "rejected", fill: "var(--warning)", dot: "bg-warning" },
  { id: "failed", fill: "var(--danger)", dot: "bg-danger" },
] as const;

export default function PulseChart({ series }: { series: LogPulseMinute[] }) {
  const t = useTranslations("Logs.live.board");
  const format = useFormatter();
  const empty = series.every((minute) => minute.ok + minute.rejected + minute.failed === 0);
  const minuteLabel = (at: number) => format.dateTime(new Date(at), MINUTE);

  return (
    <Card className="gap-4">
      <Card.Header className="flex-row flex-wrap items-center justify-between gap-2">
        <Card.Title>{t("chartTitle")}</Card.Title>
        <span className="flex flex-wrap gap-3">
          {SERIES.map((item) => (
            <span key={item.id} className="inline-flex items-center gap-1.5 text-xs text-muted">
              <span aria-hidden className={`size-2.5 rounded-full ${item.dot}`} />
              {t("series", { series: item.id })}
            </span>
          ))}
        </span>
      </Card.Header>
      {empty ? (
        <Card.Description>{t("chartEmpty", { minutes: PULSE_WINDOW_MINUTES })}</Card.Description>
      ) : (
        <div className="h-44">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={series} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid {...GRID} />
              <XAxis
                dataKey="at"
                tick={TICK}
                tickLine={false}
                axisLine={false}
                minTickGap={32}
                tickFormatter={(value) => minuteLabel(Number(value))}
              />
              <YAxis
                tick={TICK}
                tickLine={false}
                axisLine={false}
                width={32}
                allowDecimals={false}
                tickCount={4}
                tickFormatter={(value) => format.number(Number(value), "integer")}
              />
              <Tooltip
                cursor={HOVER}
                content={(props) => (
                  <ChartTooltip
                    active={props.active}
                    payload={props.payload}
                    labelText={props.label != null ? minuteLabel(Number(props.label)) : undefined}
                    formatValue={(_, value) => format.number(value, "integer")}
                  />
                )}
              />
              {SERIES.map((item) => (
                <Bar
                  key={item.id}
                  dataKey={item.id}
                  name={t("series", { series: item.id })}
                  stackId="finished"
                  fill={item.fill}
                  maxBarSize={20}
                  radius={[4, 4, 0, 0]}
                  isAnimationActive={false}
                  {...GAP}
                />
              ))}
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
    </Card>
  );
}
