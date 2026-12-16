"use client";

import { Chip } from "@heroui/react";
import { useTranslations } from "next-intl";
import type { McpReviewStatus, McpReviewSummary } from "@/types/mcp-build";
import { reviewCategories, reviewColor, reviewedTotal } from "./builder-build-view";

const STATUSES: McpReviewStatus[] = ["passed", "fixed", "unresolved", "unreviewed"];

export default function BuilderJevSummary({ summary }: { summary: McpReviewSummary }) {
  const t = useTranslations("Mcp");
  const categories = reviewCategories(summary);

  if (!summary.enabled) return <p className="text-sm text-muted">{t("jev.off")}</p>;

  return (
    <div className="flex flex-col gap-3">
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">{t("jev.summaryTitle")}</p>
        <p className="text-sm break-words text-muted">
          {t("jev.summary", { total: reviewedTotal(summary), model: summary.model || "-" })}
        </p>
      </div>
      <ul className="flex flex-wrap gap-2" aria-label={t("jev.summaryTitle")}>
        {STATUSES.map((status) => (
          <li key={status}>
            <Chip size="sm" variant="soft" color={summary[status] ? reviewColor(status) : "default"}>
              {t("jev.count", { status, count: summary[status] })}
            </Chip>
          </li>
        ))}
      </ul>
      {categories.length ? (
        <div className="space-y-2">
          <p className="text-sm text-muted">{t("jev.categoriesTitle")}</p>
          <ul className="flex flex-wrap gap-2" aria-label={t("jev.categoriesTitle")}>
            {categories.map(({ category, count }) => (
              <li key={category}>
                <Chip size="sm" variant="soft">
                  {t("jev.categoryCount", { category, count })}
                </Chip>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {summary.lessons.length ? (
        <div className="space-y-2">
          <p className="text-sm text-muted">{t("jev.lessonsTitle")}</p>
          <ul className="flex list-disc flex-col gap-1 pl-5 text-sm break-words text-foreground">
            {summary.lessons.map((lesson) => (
              <li key={lesson.category}>
                {t("jev.lesson", { category: lesson.category })}
                {lesson.advice ? (
                  <span className="block text-muted">{t("jev.lessonAdvice", { count: lesson.adviceCount, advice: lesson.advice })}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
