"use client";

import { Label, Meter } from "@heroui/react";
import { useTranslations } from "next-intl";
import { usageRatio } from "@/lib/gateway/request-logs/log-live";
import { meterColor } from "@/lib/utils/budget";
import type { ConnectBudgetPeriod, ConnectBudgetUsage } from "@/types/connect";

const USED_TEXT = { accent: "text-muted", warning: "text-warning", danger: "text-danger" } as const;

export default function ShareBudgetMeter({
  usage,
  period,
  label,
}: {
  usage: ConnectBudgetUsage;
  period: ConnectBudgetPeriod;
  label: string;
}) {
  const t = useTranslations("HubConnect.shares.budgetMeter");
  const ratio = usageRatio(usage) ?? 0;
  const cap = usage.maxBudget + usage.boost;
  const tone = meterColor(ratio);
  const resetsAt = usage.resetsAt ? new Date(usage.resetsAt) : null;

  return (
    <div className="min-w-0 space-y-1.5">
      <Meter
        size="sm"
        value={Math.min(1, ratio) * 100}
        color={tone}
        aria-label={t("label", { label })}
        aria-valuetext={t("used", { used: ratio })}
      >
        <div className="flex w-full flex-wrap items-baseline justify-between gap-x-3">
          <Label className="text-sm font-normal text-foreground tabular-nums">
            {t("spent", { spend: usage.spend, cap, period })}
          </Label>
          <span className={`text-xs font-medium tabular-nums ${USED_TEXT[tone]}`}>{t("used", { used: ratio })}</span>
        </div>
        <Meter.Track>
          <Meter.Fill />
        </Meter.Track>
      </Meter>
      <p className="text-xs text-muted tabular-nums">
        {t("left", {
          left: Math.max(0, cap - usage.spend),
          resets: resetsAt ? "yes" : "no",
          at: resetsAt ?? new Date(0),
        })}
      </p>
    </div>
  );
}
