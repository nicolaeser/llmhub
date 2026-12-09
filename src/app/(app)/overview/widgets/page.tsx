"use client";

import { useState } from "react";
import { Alert, Button, Card, Chip, SearchField, Table, toast, useOverlayState } from "@heroui/react";
import { LayoutDashboard, Plus, SearchX } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import PageHeader from "@/components/console/page-header";
import PageStatus, { LoadError } from "@/components/console/page-status";
import RowCard, { RowCards, TABLE_FROM_LG } from "@/components/console/row-cards";
import { useActionData } from "@/lib/hooks/use-action-data";
import { useClock } from "@/lib/hooks/use-clock";
import type { EmbedWidgetIssued, EmbedWidgetView } from "@/types/embed";
import { loadEmbedWidgetsAction } from "./_action";
import IssuedDialog, { type IssuedWidget } from "./_components/issued-dialog";
import WidgetActions, { type WidgetHandlers } from "./_components/widget-actions";
import WidgetDialog, { type WidgetDialogMode } from "./_components/widget-dialog";
import { draftOf, hasPeriod, matchesWidget, widgetStatus, type WidgetDraft, type WidgetStatus } from "./_components/widget-view";

const SEARCH_FROM = 6;
const STATUS_COLOR: Record<WidgetStatus, "success" | "default" | "warning"> = {
  active: "success",
  disabled: "default",
  expired: "warning",
};

export default function EmbedWidgetsPage() {
  const t = useTranslations("Embed");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  const now = useClock(30_000);
  const state = useActionData(loadEmbedWidgetsAction);
  const formState = useOverlayState();
  const issuedState = useOverlayState();
  const [mode, setMode] = useState<WidgetDialogMode>({ kind: "create" });
  const [formKey, setFormKey] = useState(0);
  const [issued, setIssued] = useState<IssuedWidget | null>(null);
  const [query, setQuery] = useState("");
  const data = state.data;
  const back = { href: "/overview", label: t("page.back") };

  if (!data) {
    return (
      <PageStatus
        icon={LayoutDashboard}
        back={back}
        title={t("page.title")}
        subtitle={t("page.subtitle")}
        state={state}
        layout="table"
      />
    );
  }

  const nameOf = (widget: EmbedWidgetView) => widget.title || t(`metrics.${widget.metric}.label`);
  const summaryOf = (widget: EmbedWidgetView) =>
    t("page.summary", {
      metric: t(`metrics.${widget.metric}.label`),
      period: hasPeriod(widget.metric) ? t(`periods.${widget.period}`) : "none",
    });
  const rows = data.widgets.filter((widget) => matchesWidget(`${nameOf(widget)} ${summaryOf(widget)} ${widget.origins.join(" ")}`, query));

  function openCreate() {
    setMode({ kind: "create" });
    setFormKey((key) => key + 1);
    formState.open();
  }

  function showIssued(result: EmbedWidgetIssued, config: WidgetDraft | EmbedWidgetView) {
    state.setData(result.payload);
    setIssued({ url: result.url, config, origins: result.payload.widgets.find((row) => row.id === result.id)?.origins ?? [] });
    issuedState.open();
    toast(t("page.created"), { variant: "success" });
  }

  const handlers: WidgetHandlers = {
    onEdit(widget) {
      setMode({ kind: "edit", id: widget.id, draft: draftOf(widget) });
      setFormKey((key) => key + 1);
      formState.open();
    },
    onChanged: (payload) => state.setData(payload),
    onIssued: (result, widget) => showIssued(result, widget),
  };

  function statusChip(widget: EmbedWidgetView) {
    const status = widgetStatus(widget, now.getTime());
    return (
      <Chip size="sm" variant="soft" color={STATUS_COLOR[status]}>
        {t("page.status", { status })}
      </Chip>
    );
  }

  function embedding(widget: EmbedWidgetView) {
    return (
      <span className="block min-w-0 break-words" title={widget.origins.join(", ") || undefined}>
        {t("page.origins", { count: widget.origins.length })}
        {widget.expiresAt ? (
          <span className="block text-xs text-muted">
            {t("page.expires", { date: format.dateTime(new Date(widget.expiresAt), "short") })}
          </span>
        ) : null}
      </span>
    );
  }

  function viewed(widget: EmbedWidgetView) {
    return widget.lastViewedAt
      ? t("page.viewed", { when: format.relativeTime(new Date(widget.lastViewedAt), now) })
      : t("page.neverViewed");
  }

  function owner(widget: EmbedWidgetView) {
    if (widget.own || !data?.oversees) return null;
    return widget.createdBy ? t("page.createdBy", { name: widget.createdBy }) : t("page.createdByRemoved");
  }

  return (
    <div>
      <PageHeader
        icon={LayoutDashboard}
        back={back}
        title={t("page.title")}
        subtitle={t("page.subtitle")}
        actions={
          data.metrics.length ? (
            <Button onPress={openCreate}>
              <Plus size={16} aria-hidden />
              {t("page.create")}
            </Button>
          ) : null
        }
      />
      <div className="space-y-5">
        <LoadError state={state} />
        <Alert status="accent">
          <Alert.Indicator />
          <Alert.Content className="min-w-0">
            <Alert.Description>{data.metrics.length ? t("page.intro") : t("page.noMetrics")}</Alert.Description>
          </Alert.Content>
        </Alert>
        {data.widgets.length === 0 ? (
          <EmptyState
            icon={LayoutDashboard}
            title={t("page.emptyTitle")}
            description={t("page.emptyDescription")}
            action={
              data.metrics.length ? (
                <Button onPress={openCreate}>
                  <Plus size={16} aria-hidden />
                  {t("page.create")}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <Card className="gap-4">
            {data.widgets.length >= SEARCH_FROM ? (
              <SearchField value={query} onChange={setQuery} aria-label={t("page.search")} className="w-full sm:max-w-xs">
                <SearchField.Group>
                  <SearchField.SearchIcon />
                  <SearchField.Input placeholder={t("page.search")} />
                  <SearchField.ClearButton aria-label={tCommon("close")} />
                </SearchField.Group>
              </SearchField>
            ) : null}
            {rows.length === 0 ? (
              <EmptyState icon={SearchX} title={t("page.noMatchesTitle")} description={t("page.noMatches")} />
            ) : (
              <>
                <RowCards label={t("page.title")}>
                  {rows.map((widget) => (
                    <RowCard
                      key={widget.id}
                      variant="secondary"
                      title={nameOf(widget)}
                      description={summaryOf(widget)}
                      aside={statusChip(widget)}
                      details={[
                        { label: t("page.columns", { column: "embedding" }), value: embedding(widget), wide: true },
                        { label: t("page.columns", { column: "viewed" }), value: viewed(widget) },
                        ...(owner(widget) ? [{ label: t("page.owner"), value: owner(widget) }] : []),
                      ]}
                      actions={<WidgetActions widget={widget} name={nameOf(widget)} handlers={handlers} />}
                    />
                  ))}
                </RowCards>
                <Table aria-label={t("page.title")} className={TABLE_FROM_LG}>
                  <Table.ScrollContainer>
                    <Table.Content aria-label={t("page.title")}>
                      <Table.Header>
                        <Table.Column isRowHeader id="widget">
                          {t("page.columns", { column: "widget" })}
                        </Table.Column>
                        <Table.Column id="embedding">{t("page.columns", { column: "embedding" })}</Table.Column>
                        <Table.Column id="status">{t("page.columns", { column: "status" })}</Table.Column>
                        <Table.Column id="viewed">{t("page.columns", { column: "viewed" })}</Table.Column>
                        <Table.Column>
                          <span className="sr-only">{tCommon("actions")}</span>
                        </Table.Column>
                      </Table.Header>
                      <Table.Body>
                        {rows.map((widget) => (
                          <Table.Row key={widget.id} id={widget.id}>
                            <Table.Cell>
                              <span className="block min-w-0">
                                <span className="block font-medium break-words text-foreground">{nameOf(widget)}</span>
                                <span className="block text-xs text-muted">{summaryOf(widget)}</span>
                                {owner(widget) ? <span className="block text-xs text-muted">{owner(widget)}</span> : null}
                              </span>
                            </Table.Cell>
                            <Table.Cell>{embedding(widget)}</Table.Cell>
                            <Table.Cell>{statusChip(widget)}</Table.Cell>
                            <Table.Cell>
                              <span className="text-sm text-muted">{viewed(widget)}</span>
                            </Table.Cell>
                            <Table.Cell>
                              <WidgetActions widget={widget} name={nameOf(widget)} handlers={handlers} />
                            </Table.Cell>
                          </Table.Row>
                        ))}
                      </Table.Body>
                    </Table.Content>
                  </Table.ScrollContainer>
                </Table>
              </>
            )}
          </Card>
        )}
      </div>
      {formState.isOpen ? (
        <WidgetDialog
          key={formKey}
          state={formState}
          mode={mode}
          payload={data}
          onSaved={(payload) => state.setData(payload)}
          onIssued={(result, draft) => showIssued(result, draft)}
        />
      ) : null}
      <IssuedDialog state={issuedState} issued={issued} />
    </div>
  );
}
