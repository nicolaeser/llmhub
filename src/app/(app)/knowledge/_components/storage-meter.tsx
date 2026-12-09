"use client";

import { Label, Meter } from "@heroui/react";
import { useFormatter, useTranslations } from "next-intl";
import { formatBytes } from "@/lib/utils/bytes";
import type { StorageMeter as StorageMeterValue } from "@/types/knowledge";
import { meterPercent, meterTone } from "./store-expiry";

export default function StorageMeter({
  label,
  meter,
  className,
}: {
  label: string;
  meter: StorageMeterValue;
  className?: string;
}) {
  const t = useTranslations("Knowledge.storage");
  const format = useFormatter();
  const used = formatBytes(format, meter.usedBytes);
  const percent = meterPercent(meter.usedBytes, meter.limitBytes);
  const tone = meterTone(percent);
  if (meter.limitBytes === null || percent === null) {
    return (
      <div className={`min-w-0 space-y-0.5 ${className ?? ""}`}>
        <p className="text-xs text-muted">{label}</p>
        <p className="text-sm tabular-nums text-foreground">{t("usedOnly", { used })}</p>
      </div>
    );
  }
  const limit = formatBytes(format, meter.limitBytes);
  const state = percent >= 100 ? "full" : percent >= 80 ? "near" : "ok";
  return (
    <Meter
      size="sm"
      value={Math.min(meter.usedBytes, meter.limitBytes)}
      maxValue={meter.limitBytes}
      color={tone}
      className={className}
      aria-valuetext={t("used", { used, limit, percent, state })}
    >
      <Label>{label}</Label>
      <Meter.Output>
        <span className={tone === "danger" ? "text-danger" : undefined}>{t("used", { used, limit, percent, state })}</span>
      </Meter.Output>
      <Meter.Track>
        <Meter.Fill />
      </Meter.Track>
    </Meter>
  );
}
