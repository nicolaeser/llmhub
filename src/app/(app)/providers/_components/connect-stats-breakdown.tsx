"use client";

import { Card, Label, Meter } from "@heroui/react";
import { useFormatter, useTranslations } from "next-intl";
import type { ConnectUsage } from "@/types/connect";
import type { StatsBreakdown } from "./connect-stats-view";

export default function ConnectStatsBreakdown({
  title,
  breakdown,
  labelOf,
  restLabel,
  wide,
}: {
  title: string;
  breakdown: StatsBreakdown;
  labelOf: (id: string) => string;
  restLabel: (count: number) => string;
  wide: boolean;
}) {
  const t = useTranslations("HubConnect");
  const format = useFormatter();
  const { rows, rest } = breakdown;

  const line = (key: string, name: string, share: number, usage: ConnectUsage) => (
    <li key={key} className="min-w-0 space-y-1">
      <Meter size="sm" color="accent" value={share * 100} valueLabel={format.number(share, "percent")}>
        <Label className="min-w-0 wrap-anywhere">{name}</Label>
        <Meter.Output />
        <Meter.Track>
          <Meter.Fill />
        </Meter.Track>
      </Meter>
      <p className="text-xs text-muted tabular-nums">
        {t("usage", {
          requests: usage.requests,
          tokens: format.number(usage.tokens, "compact"),
          cost: format.number(usage.cost, "money"),
        })}
      </p>
    </li>
  );

  return (
    <Card className="min-w-0 gap-4">
      <Card.Header>
        <Card.Title>{title}</Card.Title>
        <Card.Description>{t("stats.shareHint")}</Card.Description>
      </Card.Header>
      <Card.Content>
        <ul aria-label={title} className={`grid grid-cols-1 gap-x-8 gap-y-4 ${wide ? "lg:grid-cols-2" : ""}`}>
          {rows.map((row) => line(row.id, labelOf(row.id), row.share, row))}
          {rest ? line("rest", restLabel(rest.count), rest.share, rest) : null}
        </ul>
      </Card.Content>
    </Card>
  );
}
