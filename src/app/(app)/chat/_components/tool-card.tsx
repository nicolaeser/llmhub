"use client";

import { memo, useState } from "react";
import { Card, Chip, Disclosure, Spinner } from "@heroui/react";
import { Blocks, Check, CircleAlert, ImagePlus, Library, ShieldX, type LucideIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import CopyButton from "@/components/console/copy-button";
import IconTile from "@/components/console/icon-tile";
import type { ChatToolPart, ChatToolStatus } from "@/types/chat";
import { CodeBlock } from "./message-markdown";
import { argumentPreview, looksCut, prettyJson } from "./thread-view";
import { useDurationText } from "./usage-footer";

const KNOWLEDGE_SERVER = "knowledge";
const IMAGE_TOOL = "generate_image";

const STATUS_COLOR: Record<ChatToolStatus, "accent" | "success" | "danger" | "warning"> = {
  running: "accent",
  ok: "success",
  error: "danger",
  denied: "warning",
};

const STATUS_ICON: Record<Exclude<ChatToolStatus, "running">, LucideIcon> = {
  ok: Check,
  error: CircleAlert,
  denied: ShieldX,
};

function toolKind(part: ChatToolPart): "search" | "image" | "tool" {
  if (part.server === KNOWLEDGE_SERVER) return "search";
  if (part.tool === IMAGE_TOOL) return "image";
  return "tool";
}

const KIND_ICON = { search: Library, image: ImagePlus, tool: Blocks } as const;

function StatusChip({ status }: { status: ChatToolStatus }) {
  const t = useTranslations("ChatThread.tool");
  const Icon = status === "running" ? null : STATUS_ICON[status];
  return (
    <Chip size="sm" variant="soft" color={STATUS_COLOR[status]} className="shrink-0">
      {Icon ? <Icon size={14} aria-hidden /> : <Spinner size="sm" color="current" />}
      {t("status", { status })}
    </Chip>
  );
}

function ToolDetails({ part }: { part: ChatToolPart }) {
  const t = useTranslations("ChatThread.tool");
  const pretty = prettyJson(part.arguments);
  const output = part.output;
  return (
    <div className="space-y-3">
      <section className="space-y-1.5">
        <p className="text-xs font-medium text-muted">{t("arguments")}</p>
        {part.arguments.trim() ? (
          <CodeBlock
            code={pretty ?? part.arguments}
            language={pretty ? "json" : null}
            label={pretty ? "json" : t("arguments")}
            variant="tertiary"
          />
        ) : (
          <p className="text-xs text-muted">{t("noArguments")}</p>
        )}
        {looksCut(part.arguments) ? <p className="text-xs text-muted">{t("cut")}</p> : null}
      </section>
      <section className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-medium text-muted">{t("output")}</p>
          {output ? <CopyButton text={output} label={t("copyOutput")} /> : null}
        </div>
        {part.status === "denied" ? <p className="text-xs text-warning">{t("denied")}</p> : null}
        {output ? (
          <Card variant="tertiary" className="min-w-0 p-0">
            <pre className="max-h-72 overflow-y-auto p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-foreground">
              {output}
            </pre>
          </Card>
        ) : (
          <p className="text-xs text-muted">{part.status === "running" ? t("pending") : t("noOutput")}</p>
        )}
        {looksCut(output) ? <p className="text-xs text-muted">{t("cut")}</p> : null}
      </section>
    </div>
  );
}

export default memo(function ToolCard({ part }: { part: ChatToolPart }) {
  const t = useTranslations("ChatThread.tool");
  const duration = useDurationText();
  const [open, setOpen] = useState(false);
  const kind = toolKind(part);
  const preview = argumentPreview(part.arguments);
  const title = t("title", { kind, title: part.title || part.tool });

  return (
    <Card variant="secondary" className="min-w-0 gap-0 px-3 py-2">
      <Disclosure isExpanded={open} onExpandedChange={setOpen}>
        <Disclosure.Heading>
          <Disclosure.Trigger className="flex w-full min-w-0 items-center gap-3 rounded-lg text-left">
            <IconTile icon={KIND_ICON[kind]} tone={part.status === "error" ? "danger" : "neutral"} size="sm" />
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-baseline gap-1.5 text-sm">
                <span className="truncate font-medium text-foreground">{title}</span>
                {part.serverName ? (
                  <span className="hidden shrink-0 truncate text-xs text-muted sm:inline">{part.serverName}</span>
                ) : null}
              </span>
              {preview ? <span className="block truncate font-mono text-xs text-muted">{preview}</span> : null}
            </span>
            {part.durationMs !== null && part.status !== "running" ? (
              <span className="hidden shrink-0 text-xs text-muted tabular-nums sm:inline">{duration(part.durationMs)}</span>
            ) : null}
            <StatusChip status={part.status} />
            <Disclosure.Indicator className="text-muted" />
          </Disclosure.Trigger>
        </Disclosure.Heading>
        <Disclosure.Content>
          <Disclosure.Body className="px-0 pt-3 pb-1">{open ? <ToolDetails part={part} /> : null}</Disclosure.Body>
        </Disclosure.Content>
      </Disclosure>
    </Card>
  );
});
