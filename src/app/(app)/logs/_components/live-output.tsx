"use client";

import { useLayoutEffect, useRef } from "react";
import { Card } from "@heroui/react";
import { useTranslations } from "next-intl";
import type { LiveOutput, TranscriptEntry } from "@/types/logs";
import { PiiCode, PiiParts } from "../../_components/pii-placeholder";
import { isNearBottom } from "./window-range";

const STICK_SLACK_PX = 24;

function EntryTitle({ children }: { children: string }) {
  return <p className="text-xs font-medium text-foreground">{children}</p>;
}

function EntryBody({ entry }: { entry: TranscriptEntry }) {
  const t = useTranslations("Logs.detail");
  const tChat = useTranslations("Logs.chat");
  if (entry.kind === "tool_call" || entry.kind === "tool_result") {
    const title =
      entry.kind === "tool_result" ? t("toolResult") : entry.name ? t("toolCall", { name: entry.name }) : tChat("toolCall");
    return (
      <div className="space-y-1">
        <EntryTitle>{title}</EntryTitle>
        {entry.text ? <PiiCode text={entry.text} /> : null}
      </div>
    );
  }
  if (entry.kind === "media") return <p className="text-sm text-muted">{t("media", { media: entry.text })}</p>;
  const tone = entry.kind === "reasoning" ? "text-muted" : "text-foreground";
  return (
    <p className={`text-sm leading-relaxed break-words whitespace-pre-wrap ${tone}`}>
      <PiiParts text={entry.text} />
    </p>
  );
}

export default function LiveOutputView({ output }: { output: LiveOutput }) {
  const t = useTranslations("Logs.live");
  const pane = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);

  useLayoutEffect(() => {
    const node = pane.current;
    if (node && stuck.current) node.scrollTop = node.scrollHeight;
  }, [output]);

  if (!output.entries.length) return null;
  return (
    <Card variant="secondary" className="gap-0 p-0">
      <div
        ref={pane}
        tabIndex={0}
        role="region"
        aria-label={t("outputTail")}
        className="max-h-64 space-y-2 overflow-y-auto p-3"
        onScroll={(event) => {
          const node = event.currentTarget;
          stuck.current = isNearBottom(node.scrollTop, node.clientHeight, node.scrollHeight, STICK_SLACK_PX);
        }}
      >
        {output.clipped ? <p className="text-xs text-muted">{t("outputClipped")}</p> : null}
        {output.entries.map((entry, index) => (
          <EntryBody key={`${entry.kind}:${entry.callId ?? entry.name ?? ""}:${index}`} entry={entry} />
        ))}
      </div>
    </Card>
  );
}
