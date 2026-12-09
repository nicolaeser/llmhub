"use client";

import type { ReactNode } from "react";
import { Card, Chip, Spinner } from "@heroui/react";
import { useTranslations } from "next-intl";
import { useClock } from "@/lib/hooks/use-clock";
import type { LiveOutput, RunningRequest } from "@/types/logs";
import LiveOutputView from "./live-output";
import { useSessionFormat } from "./session-format";

const TICK_MS = 1_000;
const NO_OUTPUT: Record<string, LiveOutput> = {};
const ROW_CLASS = "flex flex-wrap items-center justify-between gap-x-4 gap-y-1";

export function RunningRow({
  item,
  output,
  duration,
  keyLabel,
}: {
  item: RunningRequest;
  output?: LiveOutput;
  duration: string;
  keyLabel?: (keyId: string) => string;
}) {
  const t = useTranslations("Logs.live");
  const tDetail = useTranslations("Logs.detail");
  const body = item.output === "live" ? output : undefined;
  const summary = (
    <>
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-sm font-medium break-words text-foreground">{item.model || t("unknownModel")}</span>
        <span className="font-mono text-xs break-all text-muted">{item.endpoint}</span>
        {item.stream ? (
          <Chip size="sm" variant="soft">
            {t("streaming")}
          </Chip>
        ) : null}
        {keyLabel && item.keyId ? <span className="text-xs break-words text-muted">{keyLabel(item.keyId)}</span> : null}
      </span>
      <span className="text-sm whitespace-nowrap text-muted tabular-nums">{t("runningFor", { duration })}</span>
    </>
  );

  if (!body && item.output !== "withheld") {
    return <li className={ROW_CLASS}>{summary}</li>;
  }

  return (
    <li className="space-y-2">
      <div className={ROW_CLASS}>{summary}</div>
      {item.output === "withheld" ? <p className="text-sm text-muted">{tDetail("noPermission")}</p> : null}
      {body ? <LiveOutputView output={body} /> : null}
    </li>
  );
}

export default function RunningRequests({
  items,
  outputById,
  keyLabel,
  action,
  className,
}: {
  items: RunningRequest[];
  outputById?: Record<string, LiveOutput>;
  keyLabel?: (keyId: string) => string;
  action?: ReactNode;
  className?: string;
}) {
  const t = useTranslations("Logs.live");
  const session = useSessionFormat();
  const now = useClock(TICK_MS).getTime();
  const output = outputById ?? NO_OUTPUT;

  if (!items.length) return null;

  return (
    <Card className={className}>
      <Card.Header className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <Card.Title className="flex items-center gap-2">
            <Spinner size="sm" />
            <span aria-live="polite">{t("runningTitle", { count: items.length })}</span>
          </Card.Title>
          <Card.Description>{t("runningHint")}</Card.Description>
        </div>
        {action}
      </Card.Header>
      <Card.Content>
        <ul className="space-y-2">
          {items.map((item) => (
            <RunningRow
              key={item.id}
              item={item}
              output={output[item.id]}
              duration={session.duration(now - Date.parse(item.startedAt))}
              keyLabel={keyLabel}
            />
          ))}
        </ul>
      </Card.Content>
    </Card>
  );
}
