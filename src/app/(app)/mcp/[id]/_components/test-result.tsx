"use client";

import { Alert } from "@heroui/react";
import { useTranslations } from "next-intl";
import type { McpProbeResult } from "@/types/mcp";

export default function TestResult({ result, signIn = false }: { result: McpProbeResult; signIn?: boolean }) {
  const t = useTranslations("Mcp");
  if (signIn && result.error === "MCP_AUTH_REQUIRED") {
    return (
      <Alert status="accent">
        <Alert.Indicator />
        <Alert.Content>
          <Alert.Title>{t("form.oauthReady")}</Alert.Title>
          <Alert.Description>{t("form.oauthReadyHint")}</Alert.Description>
        </Alert.Content>
      </Alert>
    );
  }
  return (
    <Alert status={result.connected ? "success" : "danger"}>
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Title>
          {result.connected
            ? t("form.testOk", { named: String(Boolean(result.serverName)), name: result.serverName, count: result.tools.length })
            : t("form.testFailed")}
        </Alert.Title>
        <Alert.Description>
          {result.connected
            ? t("protocol", { era: result.era ?? "unknown", version: result.protocolVersion })
            : t("errors.code", { code: result.error })}
        </Alert.Description>
      </Alert.Content>
    </Alert>
  );
}
