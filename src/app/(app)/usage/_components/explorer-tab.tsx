"use client";

import { useMemo, useState } from "react";
import {
  Alert,
  Button,
  Card,
  Chip,
  Disclosure,
  Label,
  ListBox,
  SearchField,
  Select,
  Separator,
  Table,
} from "@heroui/react";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  ChevronDown,
  ChevronRight,
  CircleDollarSign,
  Coins,
  Search,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { loadCostExplorerAction } from "../_action";
import EmptyState from "@/components/console/empty-state";
import PageStatus, { LoadError, SectionLoading } from "@/components/console/page-status";
import RowCard, { RowCards, TABLE_FROM_LG } from "@/components/console/row-cards";
import SearchSelect from "@/components/console/search-select";
import StatCard from "@/components/console/stat-card";
import { columnSort, descriptorOf, sortByColumn, type ColumnSort } from "@/components/console/table-sort";
import { useActionData } from "@/lib/hooks/use-action-data";
import { BELOW_MD, useMediaQuery } from "@/lib/hooks/use-media-query";
import { setSearchParams, useSearchString } from "@/lib/hooks/use-search-param";
import {
  DEFAULT_EXPLORER_QUERY,
  EXPLORER_METRICS,
  EXPLORER_OTHER_ID,
  EXPLORER_RANGES,
  explorerQueryFromSearch,
  explorerQueryParams,
  labelKeyOfGroup,
  parseExplorerGroupBy,
  parseExplorerMetric,
} from "@/lib/usage/usage-query";
import { SYSTEM_SLICE, UNASSIGNED_SLICE } from "@/lib/usage/usage-stats";
import ExplorerCharts from "./explorer-charts";
import type { PickerItem } from "@/types/console";
import type { ExplorerGroupBy, ExplorerMetric, ExplorerQuery, ExplorerRow } from "@/types/usage";

type TenantGroup = "org" | "team" | "project" | "member" | "key" | "user";
type FilterKey = "model" | "orgId" | "teamId" | "projectId" | "memberId" | "keyId" | "userId";

const TENANT_GROUPS = new Set<string>(["org", "team", "project", "member", "key", "user"]);
const NO_BREAKDOWN = "__none__";
const ANY_LABEL = "__any__";
const SEARCH_FROM = 6;

function listedWith(options: string[], value: string): PickerItem[] {
  const listed = !value || options.includes(value) ? options : [...options, value];
  return listed.map((id) => ({ id, label: id }));
}

function rowKey(prefix: string, id: string): string {
  return `${prefix}:${id || "__empty__"}`;
}

export default function ExplorerTab() {
  const t = useTranslations("Usage");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  const search = useSearchString();
  const query = useMemo(() => explorerQueryFromSearch(search ?? ""), [search]);
  const [picked, setPicked] = useState<Partial<Record<FilterKey, PickerItem>>>({});
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [sort, setSort] = useState<ColumnSort | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const compact = useMediaQuery(BELOW_MD);
  const explorer = useActionData(() => loadCostExplorerAction(explorerQueryFromSearch(window.location.search)));
  const { data, pending } = explorer;

  function apply(patch: Partial<ExplorerQuery>) {
    const next: ExplorerQuery = { ...query, ...patch };
    if (next.breakdownBy && next.breakdownBy === next.groupBy) next.breakdownBy = "";
    setSearchParams(explorerQueryParams(next));
    setSort(null);
    explorer.reloadWith(() => loadCostExplorerAction(next));
  }

  if (!data) {
    return <PageStatus state={explorer} layout="charts" />;
  }

  const names = data.filterOptions.names;

  const dimensionTitle = (dimension: ExplorerGroupBy): string => {
    const key = labelKeyOfGroup(dimension);
    return key ? t("explorer.labelDimension", { key }) : t("explorer.dimension", { dimension });
  };

  const displayName = (dimension: ExplorerGroupBy, item: { id: string; label: string }): string => {
    if (item.id === EXPLORER_OTHER_ID) return t("explorer.other");
    if (item.id === SYSTEM_SLICE) return t("system");
    const labelKey = labelKeyOfGroup(dimension);
    if (!item.id || item.id === UNASSIGNED_SLICE) {
      return labelKey ? t("labels.none") : t("explorer.unassigned", { dimension });
    }
    if (TENANT_GROUPS.has(dimension)) {
      return names[item.id] ?? t("deleted", { group: dimension as TenantGroup });
    }
    return item.label || item.id;
  };

  const formatMetric = (metric: ExplorerMetric, row: Pick<ExplorerRow, "cost" | "requests" | "tokens" | "errors" | "cacheSavings">): string => {
    if (metric === "cost") return format.number(row.cost, "money");
    if (metric === "cacheSavings") return format.number(row.cacheSavings, "money");
    if (metric === "requests") return format.number(row.requests, "integer");
    if (metric === "tokens") return format.number(row.tokens, "integer");
    return format.number(row.errors, "integer");
  };

  const dimensionItems: { id: ExplorerGroupBy; label: string }[] = [
    ...data.availableDimensions.map((dim) => ({
      id: dim as ExplorerGroupBy,
      label: t("explorer.dimension", { dimension: dim }),
    })),
    ...data.labelKeys.map((key) => ({
      id: `label:${key}` as ExplorerGroupBy,
      label: t("explorer.labelDimension", { key }),
    })),
  ];

  const ensureDimension = (items: { id: ExplorerGroupBy; label: string }[], value: ExplorerGroupBy | "") => {
    if (!value || items.some((item) => item.id === value)) return items;
    return [...items, { id: value, label: dimensionTitle(value) }];
  };

  const groupOptions = ensureDimension(dimensionItems, data.groupBy);
  const breakdownOptions = ensureDimension(
    dimensionItems.filter((item) => item.id !== data.groupBy),
    data.breakdownBy ?? "",
  );

  const options = (group: TenantGroup, ids: string[]): PickerItem[] =>
    ids.map((id) =>
      names[id] ? { id, label: names[id] } : { id, label: t("deleted", { group }), detail: id },
    );
  const selectedItem = (group: TenantGroup) => (id: string): PickerItem => ({
    id,
    label: t("withoutUsage", { group }),
    detail: id,
  });

  const tenantFilters = [
    {
      key: "model" as const,
      label: t("group.model"),
      options: data.filterOptions.models.map((id) => ({ id, label: id })),
      selected: (id: string): PickerItem => ({ id, label: id }),
    },
    ...(data.companyView && !query.orgId
      ? []
      : [
          {
            key: "orgId" as const,
            label: t("group.org"),
            options: options("org", data.filterOptions.orgs),
            selected: selectedItem("org"),
          },
        ]),
    {
      key: "teamId" as const,
      label: t("group.team"),
      options: options("team", data.filterOptions.teams),
      selected: selectedItem("team"),
    },
    {
      key: "projectId" as const,
      label: t("group.project"),
      options: options("project", data.filterOptions.projects),
      selected: selectedItem("project"),
    },
    {
      key: "memberId" as const,
      label: t("group.member"),
      options: options("member", data.filterOptions.members),
      selected: selectedItem("member"),
    },
    {
      key: "keyId" as const,
      label: t("group.key"),
      options: options("key", data.filterOptions.keys),
      selected: selectedItem("key"),
    },
    {
      key: "userId" as const,
      label: t("group.user"),
      options: options("user", data.filterOptions.users),
      selected: selectedItem("user"),
    },
  ];

  const tenantFields = tenantFilters.map((filter) => {
    const value = query[filter.key];
    const kept = picked[filter.key];
    const listed = !value || filter.options.some((option) => option.id === value);
    const extra = listed ? [] : [kept?.id === value ? kept : filter.selected(value)];
    return (
      <SearchSelect
        key={filter.key}
        label={filter.label}
        items={[{ id: "all", label: tCommon("all") }, ...filter.options, ...extra]}
        value={query[filter.key] || "all"}
        onChange={(next) => {
          setPicked((current) => ({
            ...current,
            [filter.key]: filter.options.find((option) => option.id === next),
          }));
          apply({ [filter.key]: next === "all" ? "" : next });
        }}
      />
    );
  });

  const labelFields = [
    ...(data.labelKeys.length || query.labelKey
      ? [
          <SearchSelect
            key="labelKey"
            label={t("labels.key")}
            items={[{ id: ANY_LABEL, label: tCommon("all") }, ...listedWith(data.labelKeys, query.labelKey)]}
            value={query.labelKey || ANY_LABEL}
            onChange={(next) => apply({ labelKey: next === ANY_LABEL ? "" : next, labelValue: "" })}
          />,
        ]
      : []),
    ...(query.labelKey
      ? [
          <SearchSelect
            key="labelValue"
            label={t("labels.value")}
            items={[
              { id: ANY_LABEL, label: t("labels.anyValue") },
              ...listedWith(data.filterOptions.labelValues, query.labelValue),
            ]}
            value={query.labelValue || ANY_LABEL}
            onChange={(next) => apply({ labelValue: next === ANY_LABEL ? "" : next })}
          />,
        ]
      : []),
  ];

  const filterFields = [...tenantFields, ...labelFields];
  const activeFilters =
    tenantFilters.filter((filter) => query[filter.key]).length +
    (query.labelKey ? 1 : 0);

  const resetFilters = () =>
    apply({
      model: DEFAULT_EXPLORER_QUERY.model,
      orgId: DEFAULT_EXPLORER_QUERY.orgId,
      teamId: DEFAULT_EXPLORER_QUERY.teamId,
      projectId: DEFAULT_EXPLORER_QUERY.projectId,
      memberId: DEFAULT_EXPLORER_QUERY.memberId,
      keyId: DEFAULT_EXPLORER_QUERY.keyId,
      userId: DEFAULT_EXPLORER_QUERY.userId,
      labelKey: DEFAULT_EXPLORER_QUERY.labelKey,
      labelValue: DEFAULT_EXPLORER_QUERY.labelValue,
    });

  const normalizedSearch = searchText.trim().toLowerCase();
  const filteredRows = normalizedSearch
    ? data.rows.filter((row) => {
        const primaryText = displayName(data.groupBy, row).toLowerCase();
        if (primaryText.includes(normalizedSearch) || row.id.toLowerCase().includes(normalizedSearch)) return true;
        if (!data.breakdownBy || !row.children?.length) return false;
        return row.children.some(
          (child) =>
            displayName(data.breakdownBy!, child).toLowerCase().includes(normalizedSearch) ||
            child.id.toLowerCase().includes(normalizedSearch),
        );
      })
    : data.rows;

  const sortedRows = sortByColumn(filteredRows, sort, (row, column) => {
    if (column === "name") return displayName(data.groupBy, row);
    if (column === "cost") return row.cost;
    if (column === "share") return row.share;
    if (column === "requests") return row.requests;
    if (column === "tokens") return row.tokens;
    if (column === "errors") return row.errors;
    if (column === "cacheSavings") return row.cacheSavings;
    return null;
  });

  const expandScope = `${data.groupBy}|${data.breakdownBy ?? ""}`;
  const isRowExpanded = (id: string) => Boolean(expanded[`${expandScope}|${id}`]);
  const toggleRow = (id: string) => {
    const key = `${expandScope}|${id}`;
    setExpanded((current) => ({ ...current, [key]: !current[key] }));
  };
  const expandableRows = data.breakdownBy ? sortedRows.filter((row) => (row.children?.length ?? 0) > 0) : [];
  const allExpanded = expandableRows.length > 0 && expandableRows.every((row) => isRowExpanded(row.id));
  const toggleAllRows = () => {
    const target = !allExpanded;
    setExpanded((current) => {
      const next = { ...current };
      for (const row of expandableRows) next[`${expandScope}|${row.id}`] = target;
      return next;
    });
  };

  const errorRate = data.totals.requests > 0 ? data.totals.errors / data.totals.requests : 0;
  const groupTitle = dimensionTitle(data.groupBy);
  const breakdownTitle = data.breakdownBy ? dimensionTitle(data.breakdownBy) : "";
  const metricTitle = t("explorer.metric", { metric: data.metric });
  const chartTitle = data.breakdownBy
    ? t("explorer.breakdownChartTitle", { metric: metricTitle, group: groupTitle, breakdown: breakdownTitle })
    : t("explorer.dailyChartTitle", { metric: metricTitle, group: groupTitle });

  const tableRows = sortedRows.flatMap((row) => {
    const primaryLabel = displayName(data.groupBy, row);
    const hasChildren = Boolean(data.breakdownBy && row.children?.length);
    const open = hasChildren && isRowExpanded(row.id);
    const primaryKey = rowKey("p", row.id);
    const parent = (
      <Table.Row key={primaryKey} id={primaryKey}>
        <Table.Cell>
          <div className="flex items-start gap-2">
            {hasChildren ? (
              <Button
                size="sm"
                variant="ghost"
                isIconOnly
                aria-label={t("explorer.expandRow", { expanded: String(open), name: primaryLabel })}
                aria-expanded={open}
                onPress={() => toggleRow(row.id)}
              >
                {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
              </Button>
            ) : null}
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className={row.label ? "font-medium break-words" : "text-muted break-words"}>
                  {primaryLabel}
                </span>
                {hasChildren && row.children ? (
                  <Chip size="sm" variant="soft">
                    {t("explorer.breakdownCount", { count: row.children.length })}
                  </Chip>
                ) : null}
              </div>
              {hasChildren && !open && row.children && data.breakdownBy ? (
                <div className="flex flex-wrap gap-1">
                  {row.children.slice(0, 3).map((child) => (
                    <Chip key={rowKey("chip", child.id)} size="sm" variant="soft">
                      {displayName(data.breakdownBy!, child)} · {formatMetric(data.metric, child)}
                    </Chip>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        </Table.Cell>
        <Table.Cell className="tabular-nums">{format.number(row.cost, "money")}</Table.Cell>
        <Table.Cell className="tabular-nums">{format.number(row.share, "percent")}</Table.Cell>
        <Table.Cell className="tabular-nums">{format.number(row.requests, "integer")}</Table.Cell>
        <Table.Cell className="tabular-nums">{format.number(row.tokens, "integer")}</Table.Cell>
        <Table.Cell className={row.errors > 0 ? "text-danger tabular-nums" : "tabular-nums"}>
          {format.number(row.errors, "integer")}
        </Table.Cell>
        <Table.Cell className="tabular-nums">
          {data.source === "rollup" ? format.number(row.cacheSavings, "money") : tCommon("none")}
        </Table.Cell>
      </Table.Row>
    );
    if (!open || !data.breakdownBy || !row.children?.length) return [parent];
    const children = row.children.map((child) => {
      const childLabel = displayName(data.breakdownBy!, child);
      const childKey = rowKey(`c:${primaryKey}`, child.id);
      return (
        <Table.Row key={childKey} id={childKey} className="bg-default/40">
          <Table.Cell>
            <span className="block pl-8 text-sm text-muted break-words">{childLabel}</span>
          </Table.Cell>
          <Table.Cell className="text-muted tabular-nums">{format.number(child.cost, "money")}</Table.Cell>
          <Table.Cell className="text-muted tabular-nums">{format.number(child.share, "percent")}</Table.Cell>
          <Table.Cell className="text-muted tabular-nums">{format.number(child.requests, "integer")}</Table.Cell>
          <Table.Cell className="text-muted tabular-nums">{format.number(child.tokens, "integer")}</Table.Cell>
          <Table.Cell className={child.errors > 0 ? "text-danger tabular-nums" : "text-muted tabular-nums"}>
            {format.number(child.errors, "integer")}
          </Table.Cell>
          <Table.Cell className="text-muted tabular-nums">
            {data.source === "rollup" ? format.number(child.cacheSavings, "money") : tCommon("none")}
          </Table.Cell>
        </Table.Row>
      );
    });
    return [parent, ...children];
  });

  return (
    <div>
      <Card className="mb-5 gap-4">
        <Card.Header className="flex-row flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <Card.Title>{t("explorer.controlsTitle")}</Card.Title>
            <Card.Description>{t("explorer.controlsDescription")}</Card.Description>
          </div>
          {activeFilters > 0 ? (
            <Button size="sm" variant="secondary" onPress={resetFilters}>
              {t("explorer.resetFilters")}
            </Button>
          ) : null}
        </Card.Header>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Select
            selectedKey={String(query.days)}
            onSelectionChange={(key) => {
              if (key != null) apply({ days: Number(key) || DEFAULT_EXPLORER_QUERY.days });
            }}
            aria-label={t("range")}
            fullWidth
          >
            <Label>{t("range")}</Label>
            <Select.Trigger>
              <Select.Value />
              <Select.Indicator />
            </Select.Trigger>
            <Select.Popover>
              <ListBox aria-label={t("range")}>
                {EXPLORER_RANGES.map((n) => (
                  <ListBox.Item key={String(n)} id={String(n)} textValue={t("days", { n })}>
                    {t("days", { n })}
                    <ListBox.ItemIndicator />
                  </ListBox.Item>
                ))}
              </ListBox>
            </Select.Popover>
          </Select>

          <Select
            selectedKey={data.groupBy}
            onSelectionChange={(key) => {
              const next = parseExplorerGroupBy(key);
              if (next) apply({ groupBy: next });
            }}
            aria-label={t("explorer.groupBy")}
            fullWidth
          >
            <Label>{t("explorer.groupBy")}</Label>
            <Select.Trigger>
              <Select.Value />
              <Select.Indicator />
            </Select.Trigger>
            <Select.Popover>
              <ListBox aria-label={t("explorer.groupBy")}>
                {groupOptions.map((item) => (
                  <ListBox.Item key={item.id} id={item.id} textValue={item.label}>
                    {item.label}
                    <ListBox.ItemIndicator />
                  </ListBox.Item>
                ))}
              </ListBox>
            </Select.Popover>
          </Select>

          <Select
            selectedKey={data.breakdownBy ?? NO_BREAKDOWN}
            onSelectionChange={(key) => {
              if (key == null) return;
              const raw = String(key);
              apply({ breakdownBy: raw === NO_BREAKDOWN ? "" : (parseExplorerGroupBy(raw) ?? "") });
            }}
            aria-label={t("explorer.breakdownBy")}
            fullWidth
          >
            <Label>{t("explorer.breakdownBy")}</Label>
            <Select.Trigger>
              <Select.Value />
              <Select.Indicator />
            </Select.Trigger>
            <Select.Popover>
              <ListBox aria-label={t("explorer.breakdownBy")}>
                <ListBox.Item key={NO_BREAKDOWN} id={NO_BREAKDOWN} textValue={t("explorer.noBreakdown")}>
                  {t("explorer.noBreakdown")}
                  <ListBox.ItemIndicator />
                </ListBox.Item>
                {breakdownOptions.map((item) => (
                  <ListBox.Item key={item.id} id={item.id} textValue={item.label}>
                    {item.label}
                    <ListBox.ItemIndicator />
                  </ListBox.Item>
                ))}
              </ListBox>
            </Select.Popover>
          </Select>

          <Select
            selectedKey={data.metric}
            onSelectionChange={(key) => {
              const next = parseExplorerMetric(key);
              if (next) apply({ metric: next });
            }}
            aria-label={t("explorer.metricLabel")}
            fullWidth
          >
            <Label>{t("explorer.metricLabel")}</Label>
            <Select.Trigger>
              <Select.Value />
              <Select.Indicator />
            </Select.Trigger>
            <Select.Popover>
              <ListBox aria-label={t("explorer.metricLabel")}>
                {EXPLORER_METRICS.map((item) => (
                  <ListBox.Item
                    key={item}
                    id={item}
                    textValue={t("explorer.metric", { metric: item })}
                  >
                    {t("explorer.metric", { metric: item })}
                    <ListBox.ItemIndicator />
                  </ListBox.Item>
                ))}
              </ListBox>
            </Select.Popover>
          </Select>
        </div>

        {filterFields.length > 0 ? (
          <>
            <Separator />
            {compact ? (
              <Disclosure isExpanded={filtersOpen} onExpandedChange={setFiltersOpen}>
                <Disclosure.Heading>
                  <Disclosure.Trigger className="flex w-full items-center justify-between gap-2 text-sm font-medium">
                    <span className="flex items-center gap-2">
                      <SlidersHorizontal size={14} aria-hidden />
                      {t("filters", { count: activeFilters })}
                    </span>
                    <Disclosure.Indicator />
                  </Disclosure.Trigger>
                </Disclosure.Heading>
                <Disclosure.Content>
                  <Disclosure.Body className="grid gap-3 pt-4">{filterFields}</Disclosure.Body>
                </Disclosure.Content>
              </Disclosure>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">{filterFields}</div>
            )}
          </>
        ) : null}
      </Card>

      <LoadError state={explorer} className="mb-5" />

      <div aria-busy={pending} className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard
          icon={CircleDollarSign}
          label={t("metrics.spend")}
          value={pending ? null : format.number(data.totals.cost, "money")}
        />
        <StatCard
          icon={Activity}
          tone="success"
          label={t("metrics.requests")}
          value={pending ? null : format.number(data.totals.requests, "integer")}
        />
        <StatCard
          icon={Coins}
          label={t("metrics.tokens")}
          value={pending ? null : format.number(data.totals.tokens, "integer")}
        />
        {data.metric === "cacheSavings" ? (
          <StatCard
            icon={Sparkles}
            tone={data.totals.cacheSavings > 0 ? "success" : "neutral"}
            label={t("explorer.metric", { metric: "cacheSavings" })}
            value={pending ? null : format.number(data.totals.cacheSavings, "money")}
          />
        ) : (
          <StatCard
            icon={AlertTriangle}
            tone={data.totals.errors > 0 ? "danger" : "neutral"}
            label={t("explorer.errorRate")}
            value={pending ? null : format.number(errorRate, "percent")}
            hint={pending ? undefined : t("explorer.errorCount", { count: data.totals.errors })}
          />
        )}
      </div>

      {pending ? (
        <div className="mt-5">
          <SectionLoading shape="charts" />
        </div>
      ) : (
        <>
          {data.source === "logs" ? (
            <Alert status="accent" className="mt-5">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Title>{t("explorer.logSourceTitle")}</Alert.Title>
                <Alert.Description>{t("explorer.logSourceDescription")}</Alert.Description>
              </Alert.Content>
            </Alert>
          ) : null}
          {data.truncated ? (
            <Alert status="warning" className="mt-5">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Title>{t("explorer.truncatedTitle")}</Alert.Title>
                <Alert.Description>{t("explorer.truncatedDescription", { limit: data.rowCap })}</Alert.Description>
              </Alert.Content>
            </Alert>
          ) : null}

          <ExplorerCharts
            title={chartTitle}
            metric={data.metric}
            seriesMode={data.seriesMode}
            seriesKeys={data.seriesKeys}
            series={data.series}
            labelOfSeriesKey={(item) => displayName(data.breakdownBy ?? data.groupBy, item)}
            labelOfCategory={(point) => displayName(data.groupBy, { id: point.key, label: point.label })}
          />

          {data.rows.length === 0 ? (
            <div className="mt-5">
              <EmptyState
                icon={BarChart3}
                title={t("explorer.emptyTitle")}
                description={t("explorer.emptyDescription")}
                action={
                  activeFilters > 0 ? (
                    <Button variant="secondary" onPress={resetFilters}>
                      {t("explorer.resetFilters")}
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <Card className="mt-5 gap-4">
              <Card.Header className="flex-row flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <Card.Title>{t("explorer.tableTitle")}</Card.Title>
                  <Card.Description>
                    {t("explorer.tableSubtitle", { count: sortedRows.length })}
                  </Card.Description>
                </div>
                <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                  {data.rows.length >= SEARCH_FROM ? (
                    <SearchField
                      value={searchText}
                      onChange={setSearchText}
                      aria-label={t("explorer.searchPlaceholder")}
                      className="w-full sm:w-64"
                    >
                      <SearchField.Group>
                        <SearchField.SearchIcon />
                        <SearchField.Input placeholder={t("explorer.searchPlaceholder")} />
                        <SearchField.ClearButton aria-label={tCommon("close")} />
                      </SearchField.Group>
                    </SearchField>
                  ) : null}
                  {expandableRows.length > 0 ? (
                    <Button size="sm" variant="secondary" onPress={toggleAllRows}>
                      {t("explorer.expandAll", { expanded: String(allExpanded) })}
                    </Button>
                  ) : null}
                </div>
              </Card.Header>

              {sortedRows.length === 0 ? (
                <EmptyState
                  icon={Search}
                  title={t("explorer.noMatchesTitle")}
                  description={t("explorer.noMatchesDescription")}
                  action={
                    <Button variant="secondary" onPress={() => setSearchText("")}>
                      {t("explorer.clearSearch")}
                    </Button>
                  }
                />
              ) : (
                <>
                  <RowCards label={t("explorer.tableTitle")}>
                    {sortedRows.map((row) => {
                      const primaryLabel = displayName(data.groupBy, row);
                      const hasChildren = Boolean(data.breakdownBy && row.children?.length);
                      return (
                        <RowCard
                          key={rowKey("card", row.id)}
                          variant="secondary"
                          title={primaryLabel}
                          aside={
                            <Chip size="sm" variant="soft">
                              {format.number(row.share, "percent")}
                            </Chip>
                          }
                          chips={
                            hasChildren && row.children && data.breakdownBy ? (
                              <>
                                {row.children.slice(0, 3).map((child) => (
                                  <Chip key={rowKey("mchip", child.id)} size="sm" variant="soft">
                                    {displayName(data.breakdownBy!, child)} · {formatMetric(data.metric, child)}
                                  </Chip>
                                ))}
                              </>
                            ) : undefined
                          }
                          details={[
                            { label: t("columns.spend"), value: format.number(row.cost, "money") },
                            { label: t("metrics.requests"), value: format.number(row.requests, "integer") },
                            { label: t("metrics.tokens"), value: format.number(row.tokens, "integer") },
                            { label: t("metrics.errors"), value: format.number(row.errors, "integer") },
                            ...(data.source === "rollup"
                              ? [
                                  {
                                    label: t("columns.savings"),
                                    value: format.number(row.cacheSavings, "money"),
                                    wide: true,
                                  },
                                ]
                              : []),
                          ]}
                          actions={
                            hasChildren && row.children && data.breakdownBy ? (
                              <Disclosure
                                className="w-full"
                                isExpanded={isRowExpanded(row.id)}
                                onExpandedChange={() => toggleRow(row.id)}
                              >
                                <Disclosure.Heading>
                                  <Disclosure.Trigger className="flex w-full items-center justify-between gap-2 text-sm font-medium">
                                    <span>
                                      {t("explorer.showBreakdown", {
                                        breakdown: breakdownTitle,
                                        count: row.children.length,
                                      })}
                                    </span>
                                    <Disclosure.Indicator />
                                  </Disclosure.Trigger>
                                </Disclosure.Heading>
                                <Disclosure.Content>
                                  <Disclosure.Body className="space-y-2 pt-3">
                                    {row.children.map((child) => (
                                      <Card key={rowKey("mchild", child.id)} variant="tertiary" className="gap-2">
                                        <div className="flex items-start justify-between gap-2">
                                          <span className="min-w-0 text-sm font-medium break-words">
                                            {displayName(data.breakdownBy!, child)}
                                          </span>
                                          <Chip size="sm" variant="soft">
                                            {format.number(child.share, "percent")}
                                          </Chip>
                                        </div>
                                        <dl className="grid grid-cols-2 gap-2 text-xs">
                                          <div>
                                            <dt className="text-muted">{t("columns.spend")}</dt>
                                            <dd className="tabular-nums">{format.number(child.cost, "money")}</dd>
                                          </div>
                                          <div>
                                            <dt className="text-muted">{t("metrics.requests")}</dt>
                                            <dd className="tabular-nums">{format.number(child.requests, "integer")}</dd>
                                          </div>
                                          <div>
                                            <dt className="text-muted">{t("metrics.tokens")}</dt>
                                            <dd className="tabular-nums">{format.number(child.tokens, "integer")}</dd>
                                          </div>
                                          <div>
                                            <dt className="text-muted">{t("metrics.errors")}</dt>
                                            <dd className="tabular-nums">{format.number(child.errors, "integer")}</dd>
                                          </div>
                                        </dl>
                                      </Card>
                                    ))}
                                  </Disclosure.Body>
                                </Disclosure.Content>
                              </Disclosure>
                            ) : undefined
                          }
                        />
                      );
                    })}
                  </RowCards>

                  <Table aria-label={t("explorer.tableTitle")} className={TABLE_FROM_LG}>
                    <Table.ScrollContainer>
                      <Table.Content
                        aria-label={t("explorer.tableTitle")}
                        className="min-w-[48rem]"
                        sortDescriptor={sort ? descriptorOf(sort) : undefined}
                        onSortChange={(descriptor) => setSort(columnSort(descriptor, sort))}
                      >
                        <Table.Header>
                          <Table.Column isRowHeader allowsSorting id="name">
                            {({ sortDirection }) => (
                              <Table.SortableColumnHeader sortDirection={sortDirection}>
                                {groupTitle}
                              </Table.SortableColumnHeader>
                            )}
                          </Table.Column>
                          <Table.Column allowsSorting id="cost">
                            {({ sortDirection }) => (
                              <Table.SortableColumnHeader sortDirection={sortDirection}>
                                {t("columns.spend")}
                              </Table.SortableColumnHeader>
                            )}
                          </Table.Column>
                          <Table.Column allowsSorting id="share">
                            {({ sortDirection }) => (
                              <Table.SortableColumnHeader sortDirection={sortDirection}>
                                {t("columns.share")}
                              </Table.SortableColumnHeader>
                            )}
                          </Table.Column>
                          <Table.Column allowsSorting id="requests">
                            {({ sortDirection }) => (
                              <Table.SortableColumnHeader sortDirection={sortDirection}>
                                {t("metrics.requests")}
                              </Table.SortableColumnHeader>
                            )}
                          </Table.Column>
                          <Table.Column allowsSorting id="tokens">
                            {({ sortDirection }) => (
                              <Table.SortableColumnHeader sortDirection={sortDirection}>
                                {t("metrics.tokens")}
                              </Table.SortableColumnHeader>
                            )}
                          </Table.Column>
                          <Table.Column allowsSorting id="errors">
                            {({ sortDirection }) => (
                              <Table.SortableColumnHeader sortDirection={sortDirection}>
                                {t("metrics.errors")}
                              </Table.SortableColumnHeader>
                            )}
                          </Table.Column>
                          <Table.Column allowsSorting id="cacheSavings">
                            {({ sortDirection }) => (
                              <Table.SortableColumnHeader sortDirection={sortDirection}>
                                {t("columns.savings")}
                              </Table.SortableColumnHeader>
                            )}
                          </Table.Column>
                        </Table.Header>
                        <Table.Body>{tableRows}</Table.Body>
                      </Table.Content>
                    </Table.ScrollContainer>
                  </Table>
                </>
              )}
            </Card>
          )}
        </>
      )}
    </div>
  );
}
