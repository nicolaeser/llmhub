"use client";

import { Card } from "@heroui/react";
import { useTranslations } from "next-intl";
import type { LiveOutput, TranscriptEntry } from "@/types/logs";
import Markdown from "./markdown";
import { PiiCode } from "./pii-placeholder";

function ToolCall({ entry }: { entry: TranscriptEntry }) {
  const t = useTranslations("Logs.detail");
  const tChat = useTranslations("Logs.chat");
  return (
    <Card variant="tertiary" className="gap-1 px-3 py-2">
      <p className="text-xs font-medium text-foreground">
        {entry.name ? t("toolCall", { name: entry.name }) : tChat("toolCall")}
      </p>
      {entry.text ? <PiiCode text={entry.text} /> : null}
    </Card>
  );
}

function EntryBody({ entry }: { entry: TranscriptEntry }) {
  const t = useTranslations("Logs.detail");
  if (entry.kind === "tool_call") return <ToolCall entry={entry} />;
  if (entry.kind === "tool_result") {
    return (
      <Card variant="tertiary" className="gap-1 px-3 py-2">
        <p className="text-xs font-medium text-foreground">{t("toolResult")}</p>
        {entry.text ? <PiiCode text={entry.text} /> : null}
      </Card>
    );
  }
  if (entry.kind === "reasoning") return <Markdown text={entry.text} pii muted />;
  if (entry.kind === "media") return <p className="text-sm text-muted">{t("media", { media: entry.text })}</p>;
  return <Markdown text={entry.text} pii />;
}

export default function LiveOutputView({ output }: { output: LiveOutput }) {
  const t = useTranslations("Logs.detail");
  if (!output.entries.length) return null;
  return (
    <div className="space-y-2">
      {output.entries.map((entry, index) => (
        <EntryBody key={`${entry.kind}:${entry.callId ?? entry.name ?? ""}:${index}`} entry={entry} />
      ))}
      {output.clipped ? <p className="text-xs text-muted">{t("truncated")}</p> : null}
    </div>
  );
}
