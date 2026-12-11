"use client";

import { useId, useState } from "react";
import { buttonVariants, Card, ToggleButton, ToggleButtonGroup } from "@heroui/react";
import { ArrowRight, CalendarDays, ChartNoAxesCombined } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import ChartTooltip from "@/components/console/chart-tooltip";
import EmptyState from "@/components/console/empty-state";
import { Link } from "@/i18n/routing";
import type { OverviewDay, OverviewTotals } from "@/types/console";

const METRICS = ["requests", "spend", "tokens"] as const;
const TICK = { fill: "var(--muted)", fontSize: 12 };
const DOT = { fill: "var(--accent)", stroke: "var(--surface)", strokeWidth: 2 };

function dayDate(day: string) {
  return new Date(`${day}T00:00:00Z`);
}

export default function ActivityChart({
  daily,
  week,
  usageHref,
}: {
  daily: OverviewDay[];
  week: OverviewTotals;
  usageHref: string | null;
}) {
  const t = useTranslations("Overview.activity");
  const metrics = useTranslations("Usage.metrics");
  const format = useFormatter();
  const fillId = useId();
  const [metric, setMetric] = useState<(typeof METRICS)[number]>("requests");
  const details = usageHref ? (
    <Link href={`${usageHref}?days=7`} className={buttonVariants({ variant: "ghost", size: "sm" })}>
      {t("details")}
      <ArrowRight size={14} aria-hidden />
    </Link>
  ) : null;

  if (!week.requests && !week.spend && !week.tokens) {
    return <EmptyState icon={ChartNoAxesCombined} title={t("empty")} description={t("emptyHint")} action={details} />;
  }

  const range = format.dateTimeRange(dayDate(daily[0].day), dayDate(daily[daily.length - 1].day), "utcDay");
  const label = metrics(metric);

  return (
    <Card render={(props) => <section {...props} />} aria-label={t("title")} className="@container min-w-0 gap-4">
      <Card.Header className="items-start justify-between gap-3 @md:flex-row">
        <div className="min-w-0 space-y-1">
          <Card.Title>{t("title")}</Card.Title>
          <p role="status" className="break-words text-sm text-muted">
            {t.rich(`total.${metric}`, {
              total: week[metric],
              value: (chunks) => (
                <span className="text-2xl font-semibold tracking-tight text-foreground tabular-nums">{chunks}</span>
              ),
            })}
          </p>
        </div>
        <ToggleButtonGroup
          size="sm"
          selectionMode="single"
          disallowEmptySelection
          aria-label={t("metric")}
          selectedKeys={[metric]}
          onSelectionChange={(keys) => {
            const next = METRICS.find((item) => keys.has(item));
            if (next) setMetric(next);
          }}
        >
          {METRICS.map((item, index) => (
            <ToggleButton key={item} id={item}>
              {index > 0 ? <ToggleButtonGroup.Separator /> : null}
              {metrics(item)}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
      </Card.Header>
      <div className="h-48 min-w-0 grow sm:h-52">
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
              tickFormatter={(day) => format.dateTime(dayDate(day), { weekday: "short", timeZone: "UTC" })}
            />
            <YAxis
              tick={TICK}
              tickLine={false}
              axisLine={false}
              width="auto"
              tickCount={5}
              allowDecimals={metric === "spend"}
              tickFormatter={(value) => format.number(value, "axis")}
            />
            <Tooltip
              isAnimationActive={false}
              cursor={{ stroke: "var(--accent)", strokeOpacity: 0.4, strokeDasharray: "4 4" }}
              content={({ active, payload, label }) => (
                <div role="status">
                  <ChartTooltip
                    active={active}
                    payload={payload}
                    labelText={typeof label === "string" ? format.dateTime(dayDate(label), "utcDate") : undefined}
                    formatValue={(_, value) => format.number(value, metric === "spend" ? "money" : "integer")}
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
              dot={{ ...DOT, r: 4 }}
              activeDot={{ ...DOT, r: 6 }}
              isAnimationActive={false}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
      <Card.Footer className="flex-wrap justify-between gap-2">
        <span className="inline-flex items-center gap-2 text-xs text-muted">
          <CalendarDays size={14} aria-hidden />
          {t("range", { range })}
        </span>
        {details}
      </Card.Footer>
    </Card>
  );
}
