"use client";

import { useState } from "react";
import { Disclosure } from "@heroui/react";
import { Brain } from "lucide-react";
import { useTranslations } from "next-intl";
import type { ChatReasoningPart } from "@/types/chat";
import MessageMarkdown from "./message-markdown";
import { useDurationText } from "./usage-footer";

const BRIEF_MS = 1_000;

export default function ReasoningBlock({ part, live }: { part: ChatReasoningPart; live: boolean }) {
  const t = useTranslations("ChatThread.reasoning");
  const duration = useDurationText();
  const [open, setOpen] = useState(false);
  const ms = part.durationMs;
  const known = ms === null ? "false" : ms < BRIEF_MS ? "brief" : "true";
  const label = live ? t("live") : t("done", { known, duration: ms === null ? "" : duration(ms) });

  return (
    <Disclosure isExpanded={open} onExpandedChange={setOpen}>
      <Disclosure.Heading>
        <Disclosure.Trigger className="flex w-fit max-w-full items-center gap-2 rounded-lg text-sm text-muted hover:text-foreground motion-safe:transition-colors">
          <Brain size={16} aria-hidden className={live ? "shrink-0 text-accent motion-safe:animate-pulse" : "shrink-0"} />
          <span className={live ? "motion-safe:animate-pulse" : undefined}>{label}</span>
          <Disclosure.Indicator />
        </Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content>
        <Disclosure.Body className="mt-1 border-l-2 border-border py-1 pr-0 pl-4">
          {open ? <MessageMarkdown text={part.text} streaming={live} size="sm" muted /> : null}
        </Disclosure.Body>
      </Disclosure.Content>
    </Disclosure>
  );
}
