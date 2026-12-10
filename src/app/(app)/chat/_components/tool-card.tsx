"use client";

import { memo, useState } from "react";
import { Card, Chip, Disclosure, Spinner } from "@heroui/react";
import { Blocks, Check, CircleAlert, ImagePlus, Library, ShieldX, Square, type LucideIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import IconTile from "@/components/console/icon-tile";
import type { Tone } from "@/types/console";
import type { ChatToolPart, ChatToolStatus } from "@/types/chat";
import { CodeBlock } from "./message-markdown";
import { argumentPreview, looksCut } from "./thread-view";
import {
  imageOutcome,
  maskSecrets,
  searchHits,
  searchPreview,
  searchQueries,
  toolArguments,
  toolKind,
  toolOutput,
  type ToolKind,
} from "./tool-view";
import { useDurationText } from "./usage-footer";

type ShownStatus = ChatToolStatus | "stopped";

const STATUS_COLOR: Record<ShownStatus, "accent" | "success" | "danger" | "warning" | "default"> = {
  running: "accent",
  ok: "success",
  error: "danger",
  denied: "warning",
  stopped: "default",
};

const STATUS_ICON: Record<Exclude<ShownStatus, "running">, LucideIcon> = {
  ok: Check,
  error: CircleAlert,
  denied: ShieldX,
  stopped: Square,
};

const STATUS_TONE: Record<ShownStatus, Tone> = {
  running: "neutral",
  ok: "neutral",
  error: "danger",
  denied: "warning",
  stopped: "neutral",
};

const KIND_ICON: Record<ToolKind, LucideIcon> = { search: Library, image: ImagePlus, tool: Blocks };

const PANE = "max-h-80 min-w-0 overflow-y-auto p-3";

function previewOf(part: ChatToolPart, kind: ToolKind): string {
  if (kind === "search") return searchPreview(part.arguments);
  return argumentPreview(maskSecrets(part.arguments));
}

function StatusChip({ status }: { status: ShownStatus }) {
  const t = useTranslations("ChatThread.tool");
  const Icon = status === "running" ? null : STATUS_ICON[status];
  return (
    <Chip size="sm" variant="soft" color={STATUS_COLOR[status]} className="shrink-0">
      {Icon ? <Icon size={14} aria-hidden /> : <Spinner size="sm" color="current" />}
      {t("status", { status })}
    </Chip>
  );
}

function Notice({ status }: { status: ShownStatus }) {
  const t = useTranslations("ChatThread.tool");
  if (status === "denied") return <p className="text-xs text-warning">{t("denied")}</p>;
  if (status === "error") return <p className="text-xs text-danger">{t("failed")}</p>;
  return null;
}

function Result({ part }: { part: ChatToolPart }) {
  const t = useTranslations("ChatThread.tool");
  const output = toolOutput(part.output);
  if (!output) return <p className="text-xs text-muted">{part.status === "running" ? t("pending") : t("noOutput")}</p>;
  return (
    <>
      <CodeBlock
        code={output.text}
        language={output.json ? "json" : null}
        label={t("output")}
        copyLabel={t("copyOutput")}
        variant="tertiary"
        flow="wrap"
      />
      {looksCut(part.output) ? <p className="text-xs text-muted">{t("cut")}</p> : null}
    </>
  );
}

function CallDetails({ part, shown }: { part: ChatToolPart; shown: ShownStatus }) {
  const t = useTranslations("ChatThread.tool");
  const input = toolArguments(part.arguments);
  return (
    <>
      {input ? (
        <>
          <CodeBlock
            code={input.text}
            language={input.json ? "json" : null}
            label={t("arguments")}
            copyLabel={t("copyInput")}
            variant="tertiary"
            flow="wrap"
          />
          {looksCut(part.arguments) ? <p className="text-xs text-muted">{t("cut")}</p> : null}
        </>
      ) : (
        <p className="text-xs text-muted">{t("noArguments")}</p>
      )}
      <Notice status={shown} />
      {part.status === "denied" && !part.output ? null : <Result part={part} />}
    </>
  );
}

function SearchDetails({ part, shown }: { part: ChatToolPart; shown: ShownStatus }) {
  const t = useTranslations("ChatThread.tool");
  const queries = searchQueries(part.arguments);
  const hits = part.status === "ok" ? searchHits(part.output) : null;
  return (
    <>
      {queries.length ? (
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted">{t("queries")}</p>
          <ul className="flex flex-wrap gap-1.5">
            {queries.map((query, index) => (
              <li key={`${index}-${query}`} className="max-w-full min-w-0">
                <Chip size="sm" variant="soft" className="max-w-full">
                  <span className="truncate">{query}</span>
                </Chip>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <Notice status={shown} />
      {hits ? (
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted">{t("hits", { count: hits.length })}</p>
          <Card variant="tertiary" className="min-w-0 gap-0 p-0">
            <ul className={`space-y-3 ${PANE}`}>
              {hits.map((hit, index) => (
                <li key={`${index}-${hit.index}`} className="min-w-0 space-y-0.5 text-xs leading-5">
                  {hit.filename ? <p className="font-medium break-words text-foreground">{hit.filename}</p> : null}
                  <p dir="auto" className="line-clamp-4 break-words whitespace-pre-wrap text-muted">
                    {hit.text}
                  </p>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      ) : part.status === "denied" && !part.output ? null : (
        <Result part={part} />
      )}
    </>
  );
}

function ImageDetails({ part, shown }: { part: ChatToolPart; shown: ShownStatus }) {
  const t = useTranslations("ChatThread.tool");
  const prompt = argumentPreview(part.arguments, 4_000);
  const outcome = part.status === "ok" ? imageOutcome(part.output) : null;
  return (
    <>
      {prompt ? (
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted">{t("prompt")}</p>
          <Card variant="tertiary" className="min-w-0 gap-0 p-0">
            <p dir="auto" className={`text-xs leading-5 break-words whitespace-pre-wrap text-foreground ${PANE}`}>
              {prompt}
            </p>
          </Card>
        </div>
      ) : null}
      <Notice status={shown} />
      {outcome ? (
        <div className="space-y-1.5">
          <p className="text-xs text-muted">{t("images", { count: outcome.count })}</p>
          {outcome.prompts.length ? (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-muted">{t("revised")}</p>
              <Card variant="tertiary" className="min-w-0 gap-0 p-0">
                <ul className={`space-y-2 ${PANE}`}>
                  {outcome.prompts.map((revised, index) => (
                    <li key={index} dir="auto" className="text-xs leading-5 break-words whitespace-pre-wrap text-foreground">
                      {revised}
                    </li>
                  ))}
                </ul>
              </Card>
            </div>
          ) : null}
        </div>
      ) : part.status === "denied" && !part.output ? null : (
        <Result part={part} />
      )}
    </>
  );
}

export default memo(function ToolCard({ part, stopped = false }: { part: ChatToolPart; stopped?: boolean }) {
  const t = useTranslations("ChatThread.tool");
  const duration = useDurationText();
  const [open, setOpen] = useState(false);
  const kind = toolKind(part);
  const preview = previewOf(part, kind);
  const title = t("title", { kind, title: part.title || part.tool });
  const took = part.durationMs !== null && part.status !== "running" ? duration(part.durationMs) : null;
  const shown: ShownStatus = stopped && part.status === "error" ? "stopped" : part.status;
  const Details = kind === "search" ? SearchDetails : kind === "image" ? ImageDetails : CallDetails;

  return (
    <Card variant="secondary" className="min-w-0 gap-0 px-3 py-2">
      <Disclosure isExpanded={open} onExpandedChange={setOpen}>
        <Disclosure.Heading>
          <Disclosure.Trigger className="flex w-full min-w-0 items-center gap-3 rounded-lg text-left">
            <IconTile icon={KIND_ICON[kind]} tone={STATUS_TONE[shown]} size="sm" />
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-baseline gap-1.5 text-sm">
                <span className="truncate font-medium text-foreground">{title}</span>
                {part.serverName ? (
                  <span className="hidden min-w-0 flex-1 truncate text-xs text-muted sm:inline">{part.serverName}</span>
                ) : null}
              </span>
              {preview ? <span className="block truncate font-mono text-xs text-muted">{preview}</span> : null}
            </span>
            {took ? <span className="hidden shrink-0 text-xs text-muted tabular-nums sm:inline">{took}</span> : null}
            <StatusChip status={shown} />
            <Disclosure.Indicator className="shrink-0 text-muted" />
          </Disclosure.Trigger>
        </Disclosure.Heading>
        <Disclosure.Content>
          <Disclosure.Body className="space-y-3 px-0 pt-3 pb-1">
            {open ? (
              <>
                {part.serverName || took ? (
                  <p className="text-xs break-words text-muted sm:hidden">{[part.serverName, took].filter(Boolean).join(" · ")}</p>
                ) : null}
                <Details part={part} shown={shown} />
              </>
            ) : null}
          </Disclosure.Body>
        </Disclosure.Content>
      </Disclosure>
    </Card>
  );
});
