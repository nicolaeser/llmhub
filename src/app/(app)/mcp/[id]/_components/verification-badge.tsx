"use client";

import { Chip } from "@heroui/react";
import { useFormatter, useTranslations } from "next-intl";
import type { HostedVerification } from "@/types/mcp";
import { verificationColor } from "./hosted-tool-view";

export default function VerificationBadge({ verification }: { verification: HostedVerification | undefined }) {
  const t = useTranslations("Mcp");
  const format = useFormatter();
  if (!verification) {
    return (
      <Chip size="sm" variant="soft">
        {t("verify.badge", { status: "none", http: 0 })}
      </Chip>
    );
  }
  const when = Number.isNaN(Date.parse(verification.at))
    ? ""
    : format.dateTime(new Date(verification.at), { dateStyle: "medium", timeStyle: "short" });
  return (
    <Chip
      size="sm"
      variant="soft"
      color={verificationColor(verification.status)}
      aria-label={t("verify.badgeLabel", { status: verification.status, when })}
    >
      {t("verify.badge", { status: verification.status, http: verification.httpStatus ?? 0 })}
    </Chip>
  );
}
