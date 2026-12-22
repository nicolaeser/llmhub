"use client";

import { Alert } from "@heroui/react";
import { useTranslations } from "next-intl";
import type { S3ProbeResult } from "@/types/s3";

type FailedProbe = Extract<S3ProbeResult, { ok: false }>;

export function probeValues(probe: FailedProbe) {
  return { code: probe.code, step: probe.step ?? "none", status: probe.status ? String(probe.status) : "none" };
}

export default function ProbeAlert({ probe, failure }: { probe: S3ProbeResult; failure: string }) {
  const t = useTranslations("Settings.storage");
  return (
    <Alert status={probe.ok ? "success" : "danger"}>
      <Alert.Indicator />
      <Alert.Content className="min-w-0">
        <Alert.Title>{t("probe.title", { ok: probe.ok ? "true" : "false" })}</Alert.Title>
        <Alert.Description className="break-words">
          {probe.ok ? t("probe.ok", { ms: probe.latencyMs, key: probe.key }) : failure}
        </Alert.Description>
      </Alert.Content>
    </Alert>
  );
}
