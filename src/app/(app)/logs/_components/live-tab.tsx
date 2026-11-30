"use client";

import { useCallback, useState } from "react";
import { Alert, Button } from "@heroui/react";
import { Activity, Bot, CheckCheck, Layers, Radio } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import { LoadError } from "@/components/console/page-status";
import StatCard from "@/components/console/stat-card";
import { useActionData } from "@/lib/hooks/use-action-data";
import { useClock } from "@/lib/hooks/use-clock";
import { isActionFail } from "@/lib/http/action-result";
import { boardCounts, nextLiveBoard } from "@/lib/gateway/request-logs/live-board";
import { blocksRunning } from "@/lib/gateway/request-logs/log-live";
import { PULSE_RECENT_MINUTES, pulseSeries, pulseTotals } from "@/lib/gateway/request-logs/log-pulse-view";
import type { LiveBoardTile, LiveOutput, LogFilterValues, LogSessionRef, RunningRequest } from "@/types/logs";
import { loadLogPulseAction } from "../_action";
import { queryFilters } from "./log-export";
import LiveSessionCard from "./live-session-card";
import PulseChart from "./pulse-chart";
import { useSessionFormat } from "./session-format";
import { useLiveReload } from "./use-live-reload";
import type { LogStream } from "./use-log-stream";

const TICK_MS = 1_000;
const PULSE_RELOAD_GAP_MS = 5_000;
const NO_TILES: readonly LiveBoardTile[] = [];

type BoardState = {
  tiles: readonly LiveBoardTile[];
  running: RunningRequest[];
  output: Record<string, LiveOutput>;
  now: number;
};

export default function LiveTab({
  filters,
  stream,
  keyLabel,
  onOpen,
  onClearBlocking,
}: {
  filters: LogFilterValues;
  stream: LogStream;
  keyLabel: (keyId: string) => string;
  onOpen: (ref: LogSessionRef) => void;
  onClearBlocking: () => void;
}) {
  const t = useTranslations("Logs.live.board");
  const tSessions = useTranslations("Logs.sessions");
  const format = useFormatter();
  const session = useSessionFormat();
  const now = useClock(TICK_MS).getTime();
  const blocked = blocksRunning(filters);
  const fetchPulse = useCallback(() => loadLogPulseAction({ filters: queryFilters(filters) }), [filters]);
  const pulseState = useActionData(fetchPulse);
  const { data: pulse, setData: setPulse } = pulseState;
  const refresh = useCallback(() => {
    fetchPulse().then((res) => {
      if (!isActionFail(res)) setPulse(res);
    });
  }, [fetchPulse, setPulse]);
  useLiveReload(true, stream, refresh, true, PULSE_RELOAD_GAP_MS);

  const [board, setBoard] = useState<BoardState>(() => ({
    tiles: nextLiveBoard(NO_TILES, stream.running, stream.output, now),
    running: stream.running,
    output: stream.output,
    now,
  }));
  if (board.running !== stream.running || board.output !== stream.output || board.now !== now) {
    setBoard({
      tiles: nextLiveBoard(board.tiles, stream.running, stream.output, now),
      running: stream.running,
      output: stream.output,
      now,
    });
  }

  const { tiles } = board;
  const counts = boardCounts(tiles);
  const oldest = stream.running.reduce((earliest, item) => Math.min(earliest, Date.parse(item.startedAt)), now);
  const recent = pulse ? pulseTotals(pulse.minutes, now) : null;
  const errors = recent ? recent.rejected + recent.failed : 0;
  const compact = (value: number) => format.number(value, "compact");

  return (
    <div className="space-y-4">
      <LoadError state={pulseState} />
      {blocked ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t("blockedTitle")}</Alert.Title>
            <Alert.Description>{t("blocked")}</Alert.Description>
            <Button size="sm" variant="secondary" className="mt-2" onPress={onClearBlocking}>
              {t("clearBlocked")}
            </Button>
          </Alert.Content>
        </Alert>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label={t("runningNow")}
          value={format.number(stream.running.length, "integer")}
          icon={Activity}
          tone={stream.running.length ? "success" : "neutral"}
          hint={t("runningNowHint", {
            state: stream.running.length ? "busy" : "idle",
            duration: session.duration(now - oldest),
          })}
        />
        <StatCard
          label={t("sessionsNow")}
          value={format.number(counts.generating, "integer")}
          icon={Bot}
          tone={counts.generating ? "success" : "neutral"}
          hint={t("sessionsWaiting", { count: counts.waiting })}
        />
        <StatCard
          label={t("finished", { minutes: PULSE_RECENT_MINUTES })}
          value={recent ? format.number(recent.requests, "integer") : null}
          icon={CheckCheck}
          tone={errors ? "warning" : "accent"}
          hint={tSessions("totals.errorRate", { errors, rate: errors / Math.max(1, recent?.requests ?? 0) })}
        />
        <StatCard
          label={t("output", { minutes: PULSE_RECENT_MINUTES })}
          value={recent ? t("outputValue", { tokens: compact(recent.outputTokens) }) : null}
          icon={Layers}
          tone="neutral"
          hint={t("outputHint", { cost: recent?.cost ?? 0 })}
        />
      </div>
      {pulse ? <PulseChart series={pulseSeries(pulse.minutes, pulse.from, now)} /> : null}
      {tiles.length ? (
        <section aria-label={t("gridTitle")} className="grid items-start gap-4 md:grid-cols-2 2xl:grid-cols-3">
          {tiles.map((tile) => (
            <LiveSessionCard
              key={tile.key}
              tile={tile}
              now={now}
              keyLabel={tile.keyId ? keyLabel(tile.keyId) : ""}
              onOpen={onOpen}
            />
          ))}
        </section>
      ) : blocked ? null : (
        <EmptyState icon={Radio} title={t("empty")} description={t("emptyHint")} />
      )}
    </div>
  );
}
