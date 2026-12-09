"use client";

import { Alert, Button, Card, Label, Meter } from "@heroui/react";
import { Wallet, Zap } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import AnimatedNumber from "@/components/console/animated-number";
import { useClock } from "@/lib/hooks/use-clock";
import { Link } from "@/i18n/routing";
import {
  budgetPeriod,
  exhaustionParts,
  headroom,
  meterColor,
  parseBudgetPeriodParts,
} from "@/lib/utils/budget";
import type { BudgetView, CapLink } from "@/types/structure";
import { budgetRatio } from "@/lib/tenancy/company-view";

export default function BudgetCard({
  chain,
  budget,
  thresholds,
  canBudget,
  canSeeSettings,
  onEdit,
  onBoost,
}: {
  chain: CapLink[];
  budget: BudgetView;
  thresholds: number[];
  canBudget: boolean;
  canSeeSettings: boolean;
  onEdit: () => void;
  onBoost: () => void;
}) {
  const t = useTranslations("Companies.budget");
  const tBudgets = useTranslations("Budgets");
  const format = useFormatter();
  const now = useClock(60_000);
  const ratio = budgetRatio(budget);
  const capped = budget.maxBudget > 0;
  const own = chain[0];
  const binding = headroom(chain);
  const limitedBy = binding && own && binding.link.kind !== own.kind ? binding : null;
  const resetsAt = budget.resetsAt ? new Date(budget.resetsAt) : null;
  const period = budgetPeriod(budget.budgetDuration) ?? "";
  const periodParts = parseBudgetPeriodParts(period);
  const periodPreset =
    period === "1h"
      ? "hourly"
      : period === "1d"
        ? "daily"
        : period === "7d"
          ? "weekly"
          : period === "30d"
            ? "monthly"
            : null;
  const periodLabel = periodPreset
    ? tBudgets("periods", { period: periodPreset })
    : periodParts
      ? tBudgets("periodCustom", { unit: periodParts.unit, count: periodParts.count })
      : null;
  const exhaust = budget.daysToExhaust != null ? exhaustionParts(budget.daysToExhaust) : null;

  return (
    <Card>
      <Card.Header className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Card.Title>{t("title")}</Card.Title>
          <Card.Description>
            {resetsAt
              ? periodLabel
                ? tBudgets("resetsWithPeriod", {
                    period: periodLabel,
                    when: resetsAt > now ? "later" : "now",
                    date: resetsAt,
                  })
                : t("resets", { when: resetsAt > now ? "later" : "now", date: resetsAt })
              : t("noReset")}
          </Card.Description>
        </div>
        {canBudget ? (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onPress={onEdit}>
              <Wallet size={14} aria-hidden />
              {t("edit", { capped: capped ? "yes" : "no" })}
            </Button>
            {capped ? (
              <Button size="sm" variant="tertiary" onPress={onBoost}>
                <Zap size={14} aria-hidden />
                {t("boost")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </Card.Header>
      <Card.Content className="space-y-4">
        {ratio != null ? (
          <Meter value={ratio * 100} color={meterColor(ratio)} aria-label={t("used")}>
            <Label>{t("used")}</Label>
            <Meter.Output />
            <Meter.Track>
              <Meter.Fill />
            </Meter.Track>
          </Meter>
        ) : null}
        <dl className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <div className="min-w-0">
            <dt className="text-xs text-muted">{t("spent")}</dt>
            <dd className="text-lg font-semibold tabular-nums">
              <AnimatedNumber value={budget.spend} format="currency" fromZero />
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-xs text-muted">{t("limit")}</dt>
            <dd className="text-lg font-semibold tabular-nums">
              {t("limitValue", {
                capped: capped ? "yes" : "no",
                cap: budget.maxBudget,
                hasBoost: budget.boost > 0 ? "yes" : "no",
                boost: budget.boost,
              })}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-xs text-muted">{t("available")}</dt>
            <dd
              className={`text-lg font-semibold tabular-nums ${binding && binding.amount <= 0 ? "text-danger" : ""}`}
            >
              {binding ? <AnimatedNumber value={binding.amount} format="currency" fromZero /> : t("unlimited")}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-xs text-muted">{t("projected")}</dt>
            <dd className="text-lg font-semibold tabular-nums">
              <AnimatedNumber value={budget.projectedMonth} format="currency" fromZero />
            </dd>
          </div>
        </dl>
        {capped ? (
          <p className="text-sm text-muted">
            {tBudgets("enforcementSummary", {
              mode: budget.budgetMode,
              capped: budget.overrunPct != null ? "yes" : "no",
              overrun: budget.overrunPct ?? 0,
            })}
          </p>
        ) : null}
        {exhaust ? (
          <p className="text-sm text-muted">
            {tBudgets("exhausts", { unit: exhaust.unit, count: exhaust.count })}
          </p>
        ) : null}
        {limitedBy ? (
          <Alert status={limitedBy.amount <= 0 ? "danger" : "warning"}>
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>
                {t("limitedBy", {
                  kind: limitedBy.link.kind,
                  alias: limitedBy.link.alias,
                  amount: limitedBy.amount,
                })}
              </Alert.Description>
            </Alert.Content>
          </Alert>
        ) : !capped ? (
          <p className="text-sm text-muted">{t("inherits")}</p>
        ) : null}
        <p className="text-sm text-muted">
          {t("alerts", {
            capped: capped ? "yes" : "no",
            levels: format.list(
              thresholds.map((value) => format.number(value / 100, "percent")),
              { type: "conjunction" },
            ),
          })}
          {canSeeSettings ? (
            <>
              {" "}
              <Link href="/settings?tab=logging" className="text-accent">
                {t("alertSettings")}
              </Link>
            </>
          ) : null}
        </p>
      </Card.Content>
    </Card>
  );
}
