"use client";

import { useCallback } from "react";
import { useTranslations } from "next-intl";
import type { ChatUsage } from "@/types/chat";
import { durationParts } from "./thread-view";

export function useDurationText() {
  const t = useTranslations("ChatThread");
  return useCallback(
    (ms: number) => {
      const parts = durationParts(ms);
      return parts.unit === "min"
        ? t("duration", { unit: "min", minutes: parts.minutes, seconds: parts.seconds })
        : t("duration", { unit: parts.unit, value: parts.value });
    },
    [t],
  );
}

export default function UsageFooter({ model, usage }: { model: string | null; usage: ChatUsage | null }) {
  const t = useTranslations("ChatThread.usage");
  const duration = useDurationText();
  const items: { key: string; text: string; mono?: boolean }[] = [];
  if (model) items.push({ key: "model", text: model, mono: true });
  if (usage) {
    const counted = usage.prompt + usage.completion > 0;
    if (counted) items.push({ key: "tokens", text: t("tokens", { prompt: usage.prompt, completion: usage.completion }) });
    if (usage.cached) items.push({ key: "cached", text: t("cached", { value: usage.cached }) });
    if (usage.reasoning) items.push({ key: "reasoning", text: t("reasoning", { value: usage.reasoning }) });
    if (usage.costUsd !== null && (counted || usage.costUsd > 0)) {
      items.push({ key: "cost", text: t("cost", { value: usage.costUsd }) });
    }
    if (usage.durationMs !== null) items.push({ key: "duration", text: duration(usage.durationMs) });
  }
  if (!items.length) return null;
  return (
    <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted tabular-nums">
      {items.map((item, index) => (
        <span key={item.key} className="flex min-w-0 items-center gap-1.5">
          <span className={item.mono ? "max-w-48 truncate font-mono" : undefined}>{item.text}</span>
          {index < items.length - 1 ? <span aria-hidden>·</span> : null}
        </span>
      ))}
    </p>
  );
}
