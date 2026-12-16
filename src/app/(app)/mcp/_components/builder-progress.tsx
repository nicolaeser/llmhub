"use client";

import { Alert, Button, Card, Chip, Disclosure, Label, ProgressBar } from "@heroui/react";
import { CircleAlert, FileSearch, FileText, Globe, RefreshCw, RotateCcw, SkipForward } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import StatCard from "@/components/console/stat-card";
import type { McpBuildView } from "@/types/mcp-build";
import { buildBusy, buildColor, buildMeter, buildOpen, canRetryOperations, canRetryPages, crawlCounts } from "./builder-build-view";
import BuilderJevSummary from "./builder-jev-summary";

export default function BuilderProgress({
  build,
  pending,
  onCancel,
  onRetryPages,
  onRetryOperations,
  onRecrawl,
}: {
  build: McpBuildView;
  pending: boolean;
  onCancel: () => void;
  onRetryPages: () => void;
  onRetryOperations: () => void;
  onRecrawl: () => void;
}) {
  const t = useTranslations("Mcp");
  const tError = useTranslations("Error");
  const format = useFormatter();
  const counts = crawlCounts(build);
  const meter = buildMeter(build);
  const open = buildOpen(build.status);
  const coverage = build.coverage;
  const number = (value: number) => format.number(value);

  return (
    <div className="flex flex-col gap-4">
      {!open || build.serverName ? (
        <div className="flex flex-wrap items-center gap-2">
          {!open ? (
            <Chip size="sm" variant="soft" color={buildColor(build.status)}>
              {t("build.status", { status: build.status })}
            </Chip>
          ) : null}
          {build.serverName ? <span className="text-sm text-muted">{t("build.extending", { name: build.serverName })}</span> : null}
        </div>
      ) : null}
      <ProgressBar
        size="sm"
        value={meter.value}
        maxValue={meter.max}
        isIndeterminate={meter.indeterminate}
        color={build.status === "failed" ? "danger" : build.status === "done" ? "success" : "accent"}
        aria-label={t("build.phase", { phase: build.progress.phase })}
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <Label>{t("build.phase", { phase: open ? build.progress.phase : "done" })}</Label>
          {!meter.indeterminate && open ? (
            <span className="text-sm text-muted tabular-nums">
              {t("build.phaseCount", { done: build.progress.done, total: build.progress.total })}
            </span>
          ) : null}
        </div>
        <ProgressBar.Track>
          <ProgressBar.Fill />
        </ProgressBar.Track>
      </ProgressBar>
      <p className="text-sm text-muted">{t("build.phaseHint", { phase: open ? build.progress.phase : "done" })}</p>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label={t("build.found")} value={number(counts.found)} icon={Globe} tone="accent" />
        <StatCard label={t("build.indexed")} value={number(counts.indexed)} icon={FileText} tone="success" />
        <StatCard label={t("build.failed")} value={number(counts.failed)} icon={CircleAlert} tone={counts.failed ? "danger" : "neutral"} />
        <StatCard label={t("build.skipped")} value={number(counts.skipped)} icon={SkipForward} tone="neutral" />
      </div>
      {coverage && coverage.total ? (
        <p className="text-sm text-muted">
          {t("build.operations", {
            total: coverage.total,
            covered: coverage.covered,
            skipped: coverage.skipped,
            failed: coverage.failed,
            pending: coverage.pending,
          })}
        </p>
      ) : null}
      {coverage?.review ? (
        <Card variant="secondary">
          <Card.Content>
            <BuilderJevSummary summary={coverage.review} />
          </Card.Content>
        </Card>
      ) : !open && build.input.review && !build.input.review.enabled ? (
        <p className="text-sm text-muted">{t("jev.off")}</p>
      ) : null}
      {build.progress.discovered ? <p className="text-sm text-muted">{t("build.discovered", { count: build.progress.discovered })}</p> : null}
      {build.progress.usage.modelCalls ? (
        <p className="text-sm text-muted tabular-nums">
          {t("build.budgetUse", {
            calls: build.progress.usage.modelCalls,
            maxCalls: build.input.budget.modelCalls,
            tokens: build.progress.usage.inputTokens,
            maxTokens: build.input.budget.inputTokens,
          })}
        </p>
      ) : null}
      {build.progress.usage.exhausted ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{t("build.budgetExhausted")}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {!build.docsStored && !open ? (
        <Alert status="default">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{t("build.docsPurged")}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {build.crawl?.stats.truncated ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{t("build.truncated", { limit: build.crawl.stats.truncated })}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {build.status === "failed" && build.error ? (
        <Alert status="danger">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t("build.failedTitle")}</Alert.Title>
            <Alert.Description>{tError("code", { code: build.error })}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {build.failures.length ? (
        <Disclosure>
          <Disclosure.Heading>
            <Disclosure.Trigger className="flex w-full items-center justify-between gap-2 text-left text-sm font-medium text-foreground">
              {t("build.failures", { count: counts.failed })}
              <Disclosure.Indicator />
            </Disclosure.Trigger>
          </Disclosure.Heading>
          <Disclosure.Content>
            <Disclosure.Body>
              <ul className="flex flex-col gap-2">
                {build.failures.map((page) => (
                  <li key={page.id} className="flex flex-wrap items-center gap-2">
                    <Chip size="sm" variant="soft" color="danger">
                      {t("build.reason", { reason: page.reason || "http_error" })}
                    </Chip>
                    <span className="min-w-0 font-mono text-xs break-all text-muted">{page.url}</span>
                  </li>
                ))}
              </ul>
            </Disclosure.Body>
          </Disclosure.Content>
        </Disclosure>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {open ? (
          <Button size="sm" variant="danger-soft" isDisabled={pending} onPress={onCancel}>
            {t("build.cancel")}
          </Button>
        ) : null}
        {canRetryPages(build) ? (
          <Button size="sm" variant="secondary" isDisabled={pending} onPress={onRetryPages}>
            <RotateCcw size={14} aria-hidden />
            {t("build.retryPages", { count: counts.failed })}
          </Button>
        ) : null}
        {canRetryOperations(build) ? (
          <Button size="sm" variant="secondary" isDisabled={pending} onPress={onRetryOperations}>
            <FileSearch size={14} aria-hidden />
            {t("build.retryOperations", { count: coverage?.failed ?? 0 })}
          </Button>
        ) : null}
        {!buildBusy(build.status) ? (
          <Button size="sm" variant="tertiary" isDisabled={pending} onPress={onRecrawl}>
            <RefreshCw size={14} aria-hidden />
            {t("build.recrawl")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
