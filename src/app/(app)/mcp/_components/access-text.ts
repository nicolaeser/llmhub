"use client";

import { useTranslations } from "next-intl";
import type { McpAccessGrant, McpAccessLevel, McpAccessSource, McpDiagnosisStep, McpRuleScope } from "@/types/mcp";
import { ruleSummary, sourceValues, stepMessage, type RuleOrigin, type RuleResult } from "./access-view";

export const RESULT_COLORS = { granted: "success", blocked: "danger", none: "default" } as const;

export function useAccessText() {
  const t = useTranslations("McpAccess");

  function level(value: McpAccessLevel): string {
    return t("level", { level: value });
  }

  function scope(value: McpRuleScope | "token" | "default"): string {
    return t("scope", { scope: value });
  }

  function source(from: McpAccessSource | null): string {
    return t("source", sourceValues(from));
  }

  function summary(grant: McpAccessGrant): string {
    const shape = ruleSummary(grant);
    if (shape.kind === "blocked") return t("summary.blocked");
    if (shape.kind === "only") return t("summary.only", { count: shape.tools });
    if (shape.kind === "inherit") return t("summary.inherit", { hidden: shape.hidden });
    return t("summary.level", { level: shape.level, extra: shape.extra, hidden: shape.hidden });
  }

  function result(value: RuleResult | null): string {
    if (!value) return t("result.unknown");
    if (value.state === "granted") return t("result.granted", { level: value.level, tools: value.tools, total: value.total });
    return t(`result.${value.state}`);
  }

  function origin(value: RuleOrigin | null): string {
    if (!value) return "";
    if (value.kind === "here") return t("origin.here");
    if (value.kind === "inherited") return value.from ? t("origin.inherited", { source: source(value.from) }) : t("origin.inheritedNone");
    return t("origin.capped", { source: source(value.from), wanted: level(value.wanted), level: level(value.level) });
  }

  function step(value: McpDiagnosisStep): string {
    const message = stepMessage(value);
    return t(`why.step.${message.id}`, message.values);
  }

  return { level, scope, source, summary, result, origin, step };
}
