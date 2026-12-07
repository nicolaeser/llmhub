"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Dropdown, Label, Skeleton, Tabs, useOverlayState } from "@heroui/react";
import { Activity, ArrowUp, ChevronDown, Download, FileJson, FileSpreadsheet, Radio } from "lucide-react";
import { useTranslations } from "next-intl";
import PageHeader from "@/components/console/page-header";
import PageStatus, { LoadError, SectionLoading } from "@/components/console/page-status";
import { useErrorToast } from "@/components/console/use-error-toast";
import { useActionData } from "@/lib/hooks/use-action-data";
import { useLiveRequests } from "@/lib/hooks/use-live";
import { useRouter } from "@/i18n/routing";
import { setSearchParams, useSearchString } from "@/lib/hooks/use-search-param";
import { mergeLiveRows } from "@/lib/gateway/request-logs/log-live";
import { logFilterParams, logFiltersFromSearch } from "@/lib/gateway/request-logs/request-log-query";
import { isActionFail } from "@/lib/http/action-result";
import type {
  LiveLogRows,
  LogKind,
  LogFilterValues,
  LogOptions,
  LogSessionRef,
  NewLogsCount,
  RequestLogDetail,
  RequestLogRow,
} from "@/types/logs";
import { countNewLogsAction, loadLogDetailAction, loadLogOptionsAction, loadLogsAction } from "./_action";
import LogDetailDialog from "./_components/log-detail-dialog";
import LogFilters from "./_components/log-filters";
import LiveTab from "./_components/live-tab";
import KeyUsageCard from "./_components/key-usage-card";
import LogTable from "./_components/log-table";
import { download, exportHref, queryFilters, sessionHref } from "./_components/log-export";
import RunningRequests from "./_components/running-requests";
import SessionList from "./_components/session-list";
import { useLogStream } from "./_components/use-log-stream";

const PAGE_SIZE = 50;
const POLL_INTERVAL_MS = 15_000;
const LIVE_RELOAD_GAP_MS = 2_000;
const NO_OPTIONS: LogOptions = { models: [], keys: [], users: [] };
type LogTab = LogKind | "live";

const LOG_TABS: readonly LogTab[] = ["requests", "live", "sessions", "spend", "audit"];
const MERGED_TABS: ReadonlySet<LogTab> = new Set(["requests", "live", "sessions"]);
const EXPORT_FORMATS = ["csv", "jsonl"] as const;

function newestOf(rows: { createdAt: string }[], current: string | null): string | null {
  return rows.reduce((newest, row) => (!newest || row.createdAt > newest ? row.createdAt : newest), current);
}

function tabOf(search: string): LogTab {
  const requested = new URLSearchParams(search).get("tab");
  return LOG_TABS.find((tab) => tab === requested) ?? "requests";
}

export default function LogsPage() {
  const t = useTranslations("Logs");
  const showError = useErrorToast();
  const router = useRouter();
  const search = useSearchString();
  const filters = useMemo(() => logFiltersFromSearch(search ?? ""), [search]);
  const filterKey = JSON.stringify(logFilterParams(filters));
  const requestedKind = tabOf(search ?? "");
  const [options, setOptions] = useState<LogOptions | null>(null);
  const [detail, setDetail] = useState<RequestLogDetail | null>(null);
  const [newestSeen, setNewestSeen] = useState<string | null>(null);
  const [fresh, setFresh] = useState<NewLogsCount | null>(null);
  const detailState = useOverlayState();
  const missedRows = useRef(false);
  const staleOthers = useRef(false);
  const logsState = useActionData(
    () =>
      loadLogsAction({ page: 1, pageSize: PAGE_SIZE, filters: queryFilters(logFiltersFromSearch(window.location.search)) }),
    (data) => {
      if (data.page !== 1) return;
      staleOthers.current = false;
      setNewestSeen(data.requests[0]?.createdAt ?? null);
    },
  );
  const { data: logs, setData: setLogs, pending } = logsState;
  const page = logs?.page ?? 1;
  const activeKind: LogTab = requestedKind === "audit" && !logs?.canAudit ? "requests" : requestedKind;
  const loaded = logs !== null;
  const streamFilters = useMemo(() => (loaded ? queryFilters(filters) : null), [loaded, filters]);
  const stream = useLogStream(streamFilters, newestSeen, receiveRows);
  const connected = stream.connected;
  const auditId = useLiveRequests()?.auditId ?? "";
  const liveKey = `${stream.version}|${auditId}`;
  const handledKey = useRef<string | null>(null);
  const reloadedAt = useRef(0);

  function receiveRows(batch: LiveLogRows) {
    if (pending) {
      missedRows.current = true;
      return;
    }
    if (!logs || logs.page !== 1) return;
    if (batch.more) {
      reloadFirstPage();
      return;
    }
    staleOthers.current = true;
    setLogs((current) => {
      const merged = mergeLiveRows(current.requests, batch.rows, current.pageSize);
      return merged.added ? { ...current, requests: merged.rows, requestTotal: current.requestTotal + merged.added } : current;
    });
    setNewestSeen((current) => newestOf(batch.rows, current));
  }

  function reloadFirstPage() {
    staleOthers.current = false;
    loadLogsAction({ page: 1, pageSize: PAGE_SIZE, filters: queryFilters(filters) }).then((res) => {
      if (isActionFail(res)) return;
      setLogs(res);
      setNewestSeen(res.requests[0]?.createdAt ?? null);
    });
  }

  useEffect(() => {
    loadLogOptionsAction().then(
      (res) => setOptions(isActionFail(res) ? NO_OPTIONS : res),
      () => setOptions(NO_OPTIONS),
    );
  }, []);

  function load(nextPage: number, nextFilters: LogFilterValues) {
    logsState.reloadWith(() => loadLogsAction({ page: nextPage, pageSize: PAGE_SIZE, filters: queryFilters(nextFilters) }));
  }

  function applyFilters(next: LogFilterValues) {
    setSearchParams(logFilterParams(next));
    load(1, next);
  }

  function openSession(ref: LogSessionRef) {
    router.push(sessionHref(ref));
  }

  function openDetail(row: RequestLogRow) {
    setDetail(null);
    detailState.open();
    loadLogDetailAction(row.id).then((res) => {
      if (isActionFail(res)) {
        detailState.close();
        showError(res.error);
        return;
      }
      setDetail(res);
    });
  }

  useEffect(() => {
    if (pending || handledKey.current === liveKey) return;
    const merged = page === 1 && MERGED_TABS.has(activeKind);
    if (handledKey.current === null || (merged && !missedRows.current)) {
      handledKey.current = liveKey;
      return;
    }
    missedRows.current = false;
    let active = true;
    const since = newestSeen;
    const timer = setTimeout(
      () => {
        handledKey.current = liveKey;
        reloadedAt.current = Date.now();
        if (page === 1) {
          loadLogsAction({ page: 1, pageSize: PAGE_SIZE, filters: queryFilters(filters) }).then((res) => {
            if (!active || isActionFail(res)) return;
            setLogs(res);
            setNewestSeen(res.requests[0]?.createdAt ?? null);
          });
          return;
        }
        if (!since) return;
        countNewLogsAction({ since, filters: queryFilters(filters) }).then((res) => {
          if (active && !isActionFail(res)) setFresh({ since, ...res });
        });
      },
      Math.max(0, reloadedAt.current + LIVE_RELOAD_GAP_MS - Date.now()),
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [pending, liveKey, activeKind, newestSeen, page, filters, setLogs]);

  useEffect(() => {
    if (page !== 1 || connected) return;
    let active = true;
    let timer: ReturnType<typeof setInterval> | undefined;
    const tick = () => {
      loadLogsAction({ page: 1, pageSize: PAGE_SIZE, filters: queryFilters(filters) }).then((res) => {
        if (!active || isActionFail(res)) return;
        setLogs(res);
        setNewestSeen(res.requests[0]?.createdAt ?? null);
      });
    };
    const schedule = () => {
      clearInterval(timer);
      timer = document.visibilityState === "visible" ? setInterval(tick, POLL_INTERVAL_MS) : undefined;
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") tick();
      schedule();
    };
    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [page, filters, connected, setLogs]);

  if (!logs || !options) {
    return (
      <PageStatus icon={Activity} title={t("title")} subtitle={t("subtitle")} state={logsState} filters={5} tabs layout="rows" />
    );
  }

  const kind = activeKind;
  const keyLabel = (id: string) => options.keys.find((item) => item.id === id)?.label ?? "";
  const total =
    kind === "requests" ? logs.requestTotal : kind === "spend" ? logs.spendTotal : logs.auditTotal;
  const newer = page > 1 && fresh && fresh.since === newestSeen && fresh.count > 0 ? fresh : null;

  return (
    <div>
      <PageHeader
        icon={Activity}
        title={t("title")}
        subtitle={t("subtitle")}
        actions={
          <Dropdown>
            <Button variant="secondary">
              <Download size={16} aria-hidden />
              {t("export")}
              <ChevronDown size={16} aria-hidden />
            </Button>
            <Dropdown.Popover placement="bottom end">
              <Dropdown.Menu
                aria-label={t("export")}
                onAction={(key) => {
                  const format = EXPORT_FORMATS.find((item) => item === key);
                  if (format) download(exportHref(kind === "live" ? "requests" : kind, format, filters));
                }}
              >
                <Dropdown.Item id="csv" textValue={t("exportCsv")}>
                  <FileSpreadsheet size={14} aria-hidden />
                  <Label>{t("exportCsv")}</Label>
                </Dropdown.Item>
                <Dropdown.Item id="jsonl" textValue={t("exportJsonl")}>
                  <FileJson size={14} aria-hidden />
                  <Label>{t("exportJsonl")}</Label>
                </Dropdown.Item>
              </Dropdown.Menu>
            </Dropdown.Popover>
          </Dropdown>
        }
      />
      <LogFilters
        key={`filters:${filterKey}`}
        pending={pending}
        options={options}
        initial={filters}
        onApply={applyFilters}
      />
      {filters.keyId ? <KeyUsageCard key={filters.keyId} keyId={filters.keyId} stream={stream} className="mb-4" /> : null}
      <Tabs
        variant="secondary"
        selectedKey={kind}
        onSelectionChange={(key) => {
          const next = String(key);
          setSearchParams({ tab: next === "requests" ? null : next });
          const opened = LOG_TABS.find((tab) => tab === next);
          if (page === 1 && opened && !MERGED_TABS.has(opened) && staleOthers.current) reloadFirstPage();
        }}
        className="mb-4 max-w-full"
      >
        <Tabs.ListContainer>
          <Tabs.List aria-label={t("title")}>
            <Tabs.Tab id="requests" className="w-auto whitespace-nowrap">
              {t("tabs.requests")}
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab id="live" className="w-auto whitespace-nowrap">
              {t("tabs.live")}
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab id="sessions" className="w-auto whitespace-nowrap">
              {t("tabs.sessions")}
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab id="spend" className="w-auto whitespace-nowrap">
              {t("tabs.spend")}
              <Tabs.Indicator />
            </Tabs.Tab>
            {logs.canAudit ? (
              <Tabs.Tab id="audit" className="w-auto whitespace-nowrap">
                {t("tabs.audit")}
                <Tabs.Indicator />
              </Tabs.Tab>
            ) : null}
          </Tabs.List>
        </Tabs.ListContainer>
      </Tabs>

      <LoadError state={logsState} className="mb-4" />

      {kind === "sessions" ? (
        <SessionList key={`sessions:${filterKey}`} filters={filters} stream={stream} onOpen={openSession} />
      ) : kind === "live" ? (
        <LiveTab
          key={`live:${filterKey}`}
          filters={filters}
          stream={stream}
          keyLabel={keyLabel}
          onOpen={openSession}
          onClearBlocking={() =>
            applyFilters({ ...filters, status: "", pii: false, guardrail: "", guardrailHit: "", label: "", to: "" })
          }
        />
      ) : (
        <>
        {newer ? (
          <div className="mb-4 flex flex-wrap items-center gap-2" aria-live="polite">
            <Button size="sm" variant="secondary" isPending={pending} onPress={() => load(1, filters)}>
              <ArrowUp size={14} aria-hidden />
              {t("newRequests", { count: newer.count, capped: String(newer.capped) })}
            </Button>
          </div>
        ) : null}

        {kind === "requests" && page === 1 && !pending ? (
          <RunningRequests
            items={stream.running}
            outputById={stream.output}
            keyLabel={keyLabel}
            action={
              <Button size="sm" variant="secondary" onPress={() => setSearchParams({ tab: "live" })}>
                <Radio size={14} aria-hidden />
                {t("live.board.open")}
              </Button>
            }
            className="mb-4"
          />
        ) : null}

        {pending ? <SectionLoading shape="table" rows={8} /> : <LogTable kind={kind} logs={logs} onOpen={openDetail} />}

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          {pending ? (
            <Skeleton className="h-3.5 w-40 rounded-lg" />
          ) : (
            <p className="text-sm text-muted">{t("pageStatus", { page, total, pageSize: logs.pageSize })}</p>
          )}
          <div className="flex gap-2">
            <Button
              variant="secondary"
              size="sm"
              isDisabled={page <= 1}
              isPending={pending}
              onPress={() => load(page - 1, filters)}
            >
              {t("prev")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              isDisabled={page * logs.pageSize >= total}
              isPending={pending}
              onPress={() => load(page + 1, filters)}
            >
              {t("next")}
            </Button>
          </div>
        </div>
        </>
      )}

      <LogDetailDialog
        state={detailState}
        detail={detail}
        onExport={(format) => {
          if (detail) download(`/internal-api/logs/${encodeURIComponent(detail.id)}/export?format=${format}`);
        }}
        onOpenSession={(opened) => {
          detailState.close();
          openSession({ sessionId: opened.sessionId, keyId: opened.keyId, userId: opened.userId });
        }}
      />
    </div>
  );
}
