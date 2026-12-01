"use client";

import type { RefObject } from "react";
import { Disclosure, Spinner } from "@heroui/react";
import { FileText, MessagesSquare } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import IconTile from "@/components/console/icon-tile";
import type { PlaygroundMessage, PlaygroundSource } from "@/types/playground";

const SHOWN_SOURCES = 6;

function Sources({ sources }: { sources: PlaygroundSource[] }) {
  const t = useTranslations("Playground");
  const format = useFormatter();
  const shown = sources.slice(0, SHOWN_SOURCES);
  return (
    <Disclosure className="mt-1 max-w-[80%]">
      <Disclosure.Heading level={3}>
        <Disclosure.Trigger className="flex items-center gap-1.5 text-xs text-muted">
          <FileText size={12} aria-hidden />
          {t("knowledge.sources", { count: sources.length })}
          <Disclosure.Indicator />
        </Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content>
        <Disclosure.Body>
          <ol className="mt-2 space-y-2">
            {shown.map((source, index) => (
              <li key={`${source.file_id}-${index}`} className="rounded-xl border border-border px-3 py-2">
                <p className="flex min-w-0 items-baseline justify-between gap-2 text-xs">
                  <span className="min-w-0 truncate font-medium text-foreground">
                    [{index + 1}] {source.filename || source.file_id}
                  </span>
                  <span className="shrink-0 text-muted tabular-nums">{format.number(source.score, { minimumFractionDigits: 3, maximumFractionDigits: 3 })}</span>
                </p>
                {source.text ? <p className="mt-1 line-clamp-3 text-xs text-muted">{source.text}</p> : null}
              </li>
            ))}
          </ol>
        </Disclosure.Body>
      </Disclosure.Content>
    </Disclosure>
  );
}

function visibleText(content: PlaygroundMessage["content"], imageMarker: string): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const chunks: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") chunks.push(part.text);
    else if (part.type === "image_url") chunks.push(imageMarker);
  }
  return chunks.join("\n");
}

export default function ChatTranscript({
  messages,
  pending,
  bottomRef,
}: {
  messages: PlaygroundMessage[];
  pending: boolean;
  bottomRef: RefObject<HTMLDivElement | null>;
}) {
  const t = useTranslations("Playground");
  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5" aria-live="polite">
      {messages.length === 0 ? (
        <div className="flex h-full flex-col items-center justify-center gap-4 text-center">
          <IconTile icon={MessagesSquare} size="xl" />
          <div>
            <p className="text-base font-semibold tracking-tight text-foreground">{t("emptyTitle")}</p>
            <p className="mt-1 max-w-sm text-sm text-balance text-muted">{t("emptyHint")}</p>
          </div>
        </div>
      ) : (
        messages.map((m, i) => {
          const text = visibleText(m.content, t("imageMarker"));
          return (
            <div
              key={i}
              className={`flex flex-col ${m.role === "user" ? "items-end" : "items-start"}`}
            >
              <div
                className={`max-w-[80%] whitespace-pre-wrap rounded-2xl px-3.5 py-2.5 text-sm ${m.role === "user" ? "bg-accent text-accent-foreground" : "bg-surface-secondary"}`}
              >
                {text || (pending ? <Spinner size="sm" color="current" /> : "")}
              </div>
              {m.role === "assistant" && m.sources?.length ? <Sources sources={m.sources} /> : null}
            </div>
          );
        })
      )}
      <div ref={bottomRef} />
    </div>
  );
}
