"use client";

import { Alert, Chip, CloseButton } from "@heroui/react";
import { useTranslations } from "next-intl";
import type { McpVerifySummary } from "@/types/mcp-verify";
import { summaryTone } from "./hosted-tool-view";

const COUNTS = ["passed", "failed", "untested", "skipped"] as const;

export default function VerifySummary({ summary, onDismiss }: { summary: McpVerifySummary; onDismiss: () => void }) {
  const t = useTranslations("Mcp");
  const tone = summaryTone(summary);
  const skippedWrites = summary.tools.filter((tool) => tool.skip === "write" || tool.skip === "post").length;
  const missingArgs = summary.tools.filter((tool) => tool.skip === "args").length;

  return (
    <Alert status={tone}>
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Title>{t("verify.resultTitle", { tone, calls: summary.calls })}</Alert.Title>
        <Alert.Description>
          <span className="flex flex-col gap-2">
            <span className="flex flex-wrap gap-2">
              {COUNTS.map((key) => (
                <Chip key={key} size="sm" variant="soft">
                  {t("verify.count", { status: key, count: summary[key] })}
                </Chip>
              ))}
              {summary.inferred ? (
                <Chip size="sm" variant="soft" color="accent">
                  {t("verify.inferred", { count: summary.inferred })}
                </Chip>
              ) : null}
            </span>
            {skippedWrites ? <span>{t("verify.skippedWrites", { count: skippedWrites })}</span> : null}
            {missingArgs ? <span>{t("verify.skippedArgs", { count: missingArgs })}</span> : null}
            {summary.capped ? <span>{t("verify.capped")}</span> : null}
          </span>
        </Alert.Description>
      </Alert.Content>
      <CloseButton aria-label={t("verify.dismiss")} onPress={onDismiss} />
    </Alert>
  );
}
