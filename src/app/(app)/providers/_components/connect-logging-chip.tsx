"use client";

import { Chip } from "@heroui/react";
import { CircleHelp, Eye, EyeOff, ScanSearch, ShieldCheck } from "lucide-react";
import { useTranslations } from "next-intl";
import type { ConnectHostLogging } from "@/types/connect";
import { LOGGING_COLOR } from "./connect-view";

const LOGGING_ICON = { on: Eye, off: EyeOff, unknown: CircleHelp } as const satisfies Record<ConnectHostLogging, unknown>;
const PII_ICON = { on: ScanSearch, off: ShieldCheck, unknown: CircleHelp } as const satisfies Record<ConnectHostLogging, unknown>;

export default function ConnectLoggingChip({ logging }: { logging: ConnectHostLogging }) {
  const t = useTranslations("HubConnect");
  const Icon = LOGGING_ICON[logging];
  return (
    <Chip size="sm" variant="soft" color={LOGGING_COLOR[logging]} className="whitespace-nowrap">
      <Icon size={12} aria-hidden />
      {t("logging", { logging })}
    </Chip>
  );
}

export function ConnectPiiChip({ pii }: { pii: ConnectHostLogging }) {
  const t = useTranslations("HubConnect");
  const Icon = PII_ICON[pii];
  return (
    <Chip size="sm" variant="soft" color={LOGGING_COLOR[pii]} className="whitespace-nowrap">
      <Icon size={12} aria-hidden />
      {t("pii", { pii })}
    </Chip>
  );
}
