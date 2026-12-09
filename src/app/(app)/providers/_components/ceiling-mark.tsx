"use client";

import { Chip } from "@heroui/react";
import { Gauge } from "lucide-react";
import { useTranslations } from "next-intl";
import { USAGE_CEILING_MAX } from "@/schemas/providers";

const MARK_STROKE = "var(--foreground)";
const MARK_WIDTH = 2;

export function CeilingLine({ ceiling }: { ceiling: number }) {
  const x = `${ceiling}%`;
  return <line x1={x} x2={x} y1="0" y2="100%" stroke={MARK_STROKE} strokeWidth={MARK_WIDTH} />;
}

export default function CeilingMark({ ceiling }: { ceiling: number }) {
  return (
    <svg aria-hidden width="100%" height="100%" className="pointer-events-none absolute inset-0 block">
      <CeilingLine ceiling={ceiling} />
    </svg>
  );
}

export function CeilingChip({ ceiling }: { ceiling: number }) {
  const t = useTranslations("Subscriptions");
  if (ceiling >= USAGE_CEILING_MAX) return null;
  return (
    <Chip size="sm" variant="soft" className="whitespace-nowrap">
      <Gauge size={12} aria-hidden />
      {t("ceilingChip", { ceiling: ceiling / 100 })}
    </Chip>
  );
}
