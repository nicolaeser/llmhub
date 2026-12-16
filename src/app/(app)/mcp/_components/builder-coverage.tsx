"use client";

import { useState } from "react";
import {
  Alert,
  Button,
  Card,
  Chip,
  Disclosure,
  ListBox,
  SearchField,
  Select,
  ToggleButton,
  ToggleButtonGroup,
} from "@heroui/react";
import { SearchX } from "lucide-react";
import { useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import type { McpCoverage } from "@/types/mcp-build";
import {
  COVERAGE_PAGE,
  coverageRows,
  operationColor,
  reviewColor,
  sourceLabel,
  type CoverageFilter,
} from "./builder-build-view";
import BuilderJevIssues from "./builder-jev-issues";
import BuilderJevSummary from "./builder-jev-summary";

export default function BuilderCoverage({
  coverage,
}: {
  coverage: McpCoverage;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const unresolved = coverage.review?.unresolved ?? 0;
  const filters: CoverageFilter[] = ["all", "covered", "skipped", "failed", ...(unresolved ? (["unresolved"] as const) : [])];
  const [filter, setFilter] = useState<CoverageFilter>(
    coverage.failed ? "failed" : unresolved ? "unresolved" : "all",
  );
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(COVERAGE_PAGE);
  const rows = coverageRows(coverage, filter, search);
  const examined = coverage.emptyPages.filter((page) => page.examined).length;
  const counts: Record<CoverageFilter, number> = {
    all: coverage.total,
    covered: coverage.covered,
    skipped: coverage.skipped,
    failed: coverage.failed,
    pending: coverage.pending,
    unresolved,
  };

  function choose(key: string) {
    const next = filters.find((item) => item === key);
    if (!next) return;
    setFilter(next);
    setShown(COVERAGE_PAGE);
  }

  return (
    <Card variant="secondary">
      <Card.Header>
        <Card.Title>{t("coverage.title")}</Card.Title>
        <Card.Description>
          {t("coverage.summary", {
            mode: coverage.mode,
            total: coverage.total,
            covered: coverage.covered,
            skipped: coverage.skipped,
            failed: coverage.failed,
          })}
        </Card.Description>
      </Card.Header>
      <Card.Content className="gap-4">
        {coverage.failed ? (
          <Alert status="warning">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>
                {t("coverage.failedHint", { count: coverage.failed })}
              </Alert.Description>
            </Alert.Content>
          </Alert>
        ) : null}
        {coverage.review ? <BuilderJevSummary summary={coverage.review} /> : null}
        {unresolved ? (
          <Alert status="warning">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>{t("jev.unresolvedHint", { count: unresolved })}</Alert.Description>
            </Alert.Content>
          </Alert>
        ) : null}
        {coverage.extraTools.length ? (
          <p className="text-sm text-muted">
            {t("coverage.extra", { count: coverage.extraTools.length })}
          </p>
        ) : null}
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
          <div className="sm:hidden">
            <Select
              fullWidth
              aria-label={t("coverage.filter")}
              selectedKey={filter}
              onSelectionChange={(key) => choose(String(key))}
            >
              <Select.Trigger>
                <Select.Value />
                <Select.Indicator />
              </Select.Trigger>
              <Select.Popover>
                <ListBox aria-label={t("coverage.filter")}>
                  {filters.map((item) => {
                    const label = t("coverage.filterOption", { filter: item, count: counts[item] });
                    return (
                      <ListBox.Item key={item} id={item} textValue={label}>
                        {label}
                        <ListBox.ItemIndicator />
                      </ListBox.Item>
                    );
                  })}
                </ListBox>
              </Select.Popover>
            </Select>
          </div>
          <div className="max-sm:hidden">
            <ToggleButtonGroup
              size="sm"
              selectionMode="single"
              disallowEmptySelection
              aria-label={t("coverage.filter")}
              selectedKeys={[filter]}
              onSelectionChange={(keys) => choose(String([...keys][0] ?? ""))}
            >
              {filters.map((item, index) => (
                <ToggleButton key={item} id={item}>
                  {index > 0 ? <ToggleButtonGroup.Separator /> : null}
                  {t("coverage.filterOption", {
                    filter: item,
                    count: counts[item],
                  })}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
          </div>
          <SearchField
            value={search}
            onChange={(value) => {
              setSearch(value);
              setShown(COVERAGE_PAGE);
            }}
            aria-label={t("coverage.search")}
            className="w-full sm:w-64"
          >
            <SearchField.Group>
              <SearchField.SearchIcon />
              <SearchField.Input placeholder={t("coverage.search")} />
              <SearchField.ClearButton aria-label={tCommon("close")} />
            </SearchField.Group>
          </SearchField>
        </div>
        {rows.length === 0 ? (
          <EmptyState icon={SearchX} title={t("coverage.noMatch")} />
        ) : null}
        <ul className="flex flex-col gap-3" aria-label={t("coverage.title")}>
          {rows.slice(0, shown).map((operation) => (
            <li key={operation.id} className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <Chip
                  size="sm"
                  variant="soft"
                  color={operationColor(operation.status)}
                >
                  {t("coverage.status", { status: operation.status })}
                </Chip>
                {operation.review ? (
                  <Chip size="sm" variant="soft" color={reviewColor(operation.review.status)}>
                    {t("jev.status", { status: operation.review.status, rounds: operation.review.rounds })}
                  </Chip>
                ) : null}
                <span className="font-mono text-xs break-all text-foreground">
                  {operation.method} {operation.path}
                </span>
                {operation.tool ? (
                  <span className="font-mono text-xs break-all text-muted">
                    {operation.tool}
                  </span>
                ) : null}
              </div>
              {operation.title ? (
                <p className="text-sm text-muted">{operation.title}</p>
              ) : null}
              {operation.code ? (
                <p className="text-sm text-muted">
                  {t("coverage.reason", { code: operation.code })}
                  {operation.reason
                    ? ` ${t("coverage.modelReason", { reason: operation.reason })}`
                    : ""}
                </p>
              ) : null}
              {operation.review?.issues.length ? <BuilderJevIssues issues={operation.review.issues} /> : null}
              {operation.sources.length ? (
                <p className="text-xs break-words text-muted">
                  {t("coverage.foundOn", {
                    origin: operation.sources[0]!.origin,
                    page: sourceLabel(operation.sources[0]!),
                    more: operation.sources.length - 1,
                  })}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
        {rows.length > shown ? (
          <Button
            size="sm"
            variant="tertiary"
            onPress={() => setShown((current) => current + COVERAGE_PAGE)}
          >
            {t("coverage.more", {
              count: Math.min(COVERAGE_PAGE, rows.length - shown),
            })}
          </Button>
        ) : null}
        {coverage.emptyPages.length ? (
          <Disclosure>
            <Disclosure.Heading>
              <Disclosure.Trigger className="flex w-full items-center justify-between gap-2 text-left text-sm font-medium text-foreground">
                {t("coverage.emptyPages", {
                  count: coverage.emptyPages.length,
                  examined,
                })}
                <Disclosure.Indicator />
              </Disclosure.Trigger>
            </Disclosure.Heading>
            <Disclosure.Content>
              <Disclosure.Body>
                <p className="mb-3 text-sm text-muted">
                  {t("coverage.emptyHint")}
                </p>
                <ul className="flex flex-col gap-2">
                  {coverage.emptyPages.slice(0, 200).map((page) => (
                    <li key={page.url} className="flex flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Chip size="sm" variant="soft">
                          {t("coverage.emptyState", {
                            examined: page.examined ? "yes" : "no",
                          })}
                        </Chip>
                        <span className="min-w-0 text-sm break-words text-foreground">
                          {page.title || page.url}
                        </span>
                      </div>
                      <span className="font-mono text-xs break-all text-muted">
                        {page.url}
                      </span>
                      {page.sections.length ? (
                        <span className="text-xs break-words text-muted">
                          {t("coverage.sections", {
                            names: page.sections.join(" · "),
                          })}
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </Disclosure.Body>
            </Disclosure.Content>
          </Disclosure>
        ) : null}
      </Card.Content>
    </Card>
  );
}
