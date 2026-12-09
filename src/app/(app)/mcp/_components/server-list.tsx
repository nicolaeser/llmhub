"use client";

import { useState } from "react";
import { ListBox, SearchField, Select, Table } from "@heroui/react";
import { SearchX } from "lucide-react";
import { useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import RowCard, { RowCards, TABLE_FROM_LG } from "@/components/console/row-cards";
import { columnSort, descriptorOf, sortByColumn, type ColumnSort } from "@/components/console/table-sort";
import { Link, useRouter } from "@/i18n/routing";
import { useActionData } from "@/lib/hooks/use-action-data";
import { setSearchParams, useSearchParam } from "@/lib/hooks/use-search-param";
import type { McpReadiness, McpServerView } from "@/types/mcp";
import { mcpReadinessAction } from "../_action";
import NextStepButton, { serverHref } from "./next-step";
import ServerMenu from "./server-actions";
import { InstanceChips, KindChip, ServerTools, StatusCell } from "./server-row";
import {
  matchesFilter,
  matchesQuery,
  nextStepOf,
  rowStatusOf,
  SERVER_FILTERS,
  serverFilterOf,
  type RowStatus,
  type StepRole,
} from "./server-view";

const SEARCH_FROM = 6;

const READINESS_LIMIT = 200;

type Row = { server: McpServerView; readiness: McpReadiness | null; status: RowStatus };

export default function ServerList({
  servers,
  role,
  onChanged,
  onDeleted,
  onExtend,
}: {
  servers: McpServerView[];
  role: StepRole;
  onChanged: (server: McpServerView) => void;
  onDeleted: (id: string) => void;
  onExtend?: (server: McpServerView) => void;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<ColumnSort | null>(null);
  const readiness = useActionData(() => mcpReadinessAction({ serverIds: servers.slice(0, READINESS_LIMIT).map((server) => server.id) }));
  const status = useSearchParam("status");
  const legacyTab = useSearchParam("tab");
  const filter = serverFilterOf(status ?? legacyTab);
  const readinessById = new Map((readiness.data ?? []).map((item) => [item.serverId, item]));
  const settled = readiness.data !== null || readiness.error !== null;
  const all: Row[] = servers.map((server) => {
    const ready = readinessById.get(server.id) ?? null;
    return { server, readiness: ready, status: rowStatusOf(server, ready, role.manage || (settled && !ready)) };
  });
  const rows = all.filter((row) => matchesFilter(row.server, row.status, filter) && matchesQuery(row.server, query));
  const shown = sortByColumn(rows, sort, (row, column) => {
    if (column === "server") return row.server.name;
    if (column === "status") return row.status.kind === "pending" ? null : row.status.value;
    if (column === "tools") return row.server.tools.length;
    return null;
  });

  function nextStep(row: Row) {
    return (
      <NextStepButton
        server={row.server}
        step={nextStepOf(row.server, row.readiness, role)}
        size="sm"
        variant="secondary"
        fallback="open"
        onChanged={onChanged}
        onOpenConnection={() => router.push(serverHref(row.server.id, "connection"))}
      />
    );
  }

  function menu(row: Row) {
    return <ServerMenu server={row.server} manages={role.manage} onChanged={onChanged} onDeleted={onDeleted} onExtend={onExtend} />;
  }

  function name(row: Row) {
    return (
      <Link href={serverHref(row.server.id)} className="font-medium break-words text-accent">
        {row.server.name}
      </Link>
    );
  }

  return (
    <div className="space-y-4">
      {servers.length >= SEARCH_FROM || filter !== "all" ? (
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
          {servers.length >= SEARCH_FROM ? (
            <SearchField value={query} onChange={setQuery} aria-label={t("list.search")} className="w-full sm:max-w-xs">
              <SearchField.Group>
                <SearchField.SearchIcon />
                <SearchField.Input placeholder={t("list.search")} />
                <SearchField.ClearButton aria-label={tCommon("close")} />
              </SearchField.Group>
            </SearchField>
          ) : null}
          <Select
            aria-label={t("list.filter")}
            className="w-full sm:w-56"
            selectedKey={filter}
            onSelectionChange={(key) => {
              const next = serverFilterOf(String(key));
              setSearchParams({ status: next === "all" ? null : next, tab: null });
            }}
          >
            <Select.Trigger>
              <Select.Value />
              <Select.Indicator />
            </Select.Trigger>
            <Select.Popover>
              <ListBox aria-label={t("list.filter")}>
                {SERVER_FILTERS.map((id) => {
                  const label = t("list.filterOption", {
                    filter: id,
                    count: all.filter((row) => matchesFilter(row.server, row.status, id)).length,
                  });
                  return (
                    <ListBox.Item key={id} id={id} textValue={label}>
                      {label}
                      <ListBox.ItemIndicator />
                    </ListBox.Item>
                  );
                })}
              </ListBox>
            </Select.Popover>
          </Select>
        </div>
      ) : null}
      {rows.length === 0 ? (
        <EmptyState icon={SearchX} title={t("list.noMatchesTitle")} description={t("list.noMatches")} />
      ) : (
        <>
          <RowCards label={t("title")}>
            {shown.map((row) => (
              <RowCard
                key={row.server.id}
                title={name(row)}
                description={row.server.description || undefined}
                aside={menu(row)}
                chips={
                  <>
                    <KindChip server={row.server} />
                    <InstanceChips server={row.server} />
                  </>
                }
                details={[
                  {
                    label: t("list.columns", { column: "status" }),
                    value: <StatusCell server={row.server} status={row.status} readiness={row.readiness} />,
                    wide: true,
                  },
                  { label: t("list.columns", { column: "tools" }), value: <ServerTools server={row.server} /> },
                ]}
                actions={nextStep(row)}
              />
            ))}
          </RowCards>
          <Table aria-label={t("title")} className={TABLE_FROM_LG}>
            <Table.ScrollContainer>
              <Table.Content
                aria-label={t("title")}
                sortDescriptor={sort ? descriptorOf(sort) : undefined}
                onSortChange={(descriptor) => setSort(columnSort(descriptor, sort))}
                onRowAction={(id) => router.push(serverHref(String(id)))}
              >
                <Table.Header>
                  <Table.Column isRowHeader allowsSorting id="server">
                    {({ sortDirection }) => (
                      <Table.SortableColumnHeader sortDirection={sortDirection}>
                        {t("list.columns", { column: "server" })}
                      </Table.SortableColumnHeader>
                    )}
                  </Table.Column>
                  <Table.Column allowsSorting id="status">
                    {({ sortDirection }) => (
                      <Table.SortableColumnHeader sortDirection={sortDirection}>
                        {t("list.columns", { column: "status" })}
                      </Table.SortableColumnHeader>
                    )}
                  </Table.Column>
                  <Table.Column allowsSorting id="tools">
                    {({ sortDirection }) => (
                      <Table.SortableColumnHeader sortDirection={sortDirection}>
                        {t("list.columns", { column: "tools" })}
                      </Table.SortableColumnHeader>
                    )}
                  </Table.Column>
                  <Table.Column>
                    <span className="sr-only">{tCommon("actions")}</span>
                  </Table.Column>
                </Table.Header>
                <Table.Body>
                  {shown.map((row) => (
                    <Table.Row key={row.server.id} id={row.server.id}>
                      <Table.Cell>
                        <div className="min-w-0 space-y-1">
                          {name(row)}
                          {row.server.description ? <p className="text-xs break-words text-muted">{row.server.description}</p> : null}
                          <div className="flex flex-wrap gap-1">
                            <KindChip server={row.server} />
                            <InstanceChips server={row.server} />
                          </div>
                        </div>
                      </Table.Cell>
                      <Table.Cell>
                        <StatusCell server={row.server} status={row.status} readiness={row.readiness} />
                      </Table.Cell>
                      <Table.Cell>
                        <ServerTools server={row.server} />
                      </Table.Cell>
                      <Table.Cell>
                        <div className="flex flex-wrap items-center justify-end gap-1">
                          {nextStep(row)}
                          {menu(row)}
                        </div>
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Content>
            </Table.ScrollContainer>
          </Table>
        </>
      )}
    </div>
  );
}
