"use client";

import { useState } from "react";
import { ListBox, SearchField, Select, Table } from "@heroui/react";
import { SearchX } from "lucide-react";
import { useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import RowCard, { RowCards, TABLE_FROM_LG } from "@/components/console/row-cards";
import { columnSort, descriptorOf, sortByColumn, type ColumnSort } from "@/components/console/table-sort";
import { setSearchParams, useSearchParam } from "@/lib/hooks/use-search-param";
import type { McpServerView } from "@/types/mcp";
import ServerActions, { type ServerFlags, type ServerHandlers } from "./server-actions";
import { hasStatusLine, ServerAccess, ServerEndpoint, ServerKindChips, ServerName, ServerStatus, ServerStatusChip, ServerStatusLine, ServerTools } from "./server-row";
import { inFilter, matchesQuery, SERVER_FILTERS, serverFilterOf } from "./server-view";

const SEARCH_FROM = 6;

export default function ServerList({
  servers,
  flags,
  handlers,
}: {
  servers: McpServerView[];
  flags: ServerFlags;
  handlers: ServerHandlers;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<ColumnSort | null>(null);
  const status = useSearchParam("status");
  const legacyTab = useSearchParam("tab");
  const filter = serverFilterOf(status ?? legacyTab);
  const rows = servers.filter((server) => inFilter(server, filter) && matchesQuery(server, query));
  const shown = sortByColumn(rows, sort, (server, column) => {
    if (column === "server") return server.name;
    if (column === "status") return server.status;
    if (column === "tools") return server.tools.length;
    if (column === "access") {
      if (server.defaultAccess !== "none") return "global";
      const labels = server.assignments.filter((rule) => rule.access !== "inherit" && rule.access !== "none").map((rule) => rule.label);
      return labels.length ? labels.join(", ") : null;
    }
    return null;
  });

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
                    count: servers.filter((server) => inFilter(server, id)).length,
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
            {shown.map((server) => (
              <RowCard
                key={server.id}
                title={server.name}
                description={server.description || undefined}
                aside={<ServerStatusChip server={server} />}
                chips={
                  server.kind !== "remote" || server.template || server.credentialMode === "person" || server.internal ? (
                    <ServerKindChips server={server} />
                  ) : undefined
                }
                details={[
                  { label: t("connect.address"), value: <ServerEndpoint server={server} />, wide: true },
                  ...(hasStatusLine(server)
                    ? [{ label: t("list.columns", { column: "status" }), value: <ServerStatusLine server={server} />, wide: true }]
                    : []),
                  { label: t("list.columns", { column: "tools" }), value: <ServerTools server={server} /> },
                  {
                    label: t("list.columns", { column: "access" }),
                    value: <ServerAccess server={server} companyId={flags.companyId} canRead={flags.canRead} />,
                  },
                ]}
                actions={<ServerActions server={server} flags={flags} handlers={handlers} />}
              />
            ))}
          </RowCards>
          <Table aria-label={t("title")} className={TABLE_FROM_LG}>
            <Table.ScrollContainer>
              <Table.Content
                aria-label={t("title")}
                sortDescriptor={sort ? descriptorOf(sort) : undefined}
                onSortChange={(descriptor) => setSort(columnSort(descriptor, sort))}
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
                  <Table.Column allowsSorting id="access">
                    {({ sortDirection }) => (
                      <Table.SortableColumnHeader sortDirection={sortDirection}>
                        {t("list.columns", { column: "access" })}
                      </Table.SortableColumnHeader>
                    )}
                  </Table.Column>
                  <Table.Column>
                    <span className="sr-only">{tCommon("actions")}</span>
                  </Table.Column>
                </Table.Header>
                <Table.Body>
                  {shown.map((server) => (
                    <Table.Row key={server.id} id={server.id}>
                      <Table.Cell>
                        <ServerName server={server} />
                      </Table.Cell>
                      <Table.Cell>
                        <ServerStatus server={server} />
                      </Table.Cell>
                      <Table.Cell>
                        <ServerTools server={server} />
                      </Table.Cell>
                      <Table.Cell>
                        <ServerAccess server={server} companyId={flags.companyId} canRead={flags.canRead} />
                      </Table.Cell>
                      <Table.Cell>
                        <ServerActions server={server} flags={flags} handlers={handlers} />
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
