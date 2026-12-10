"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@heroui/react";
import { ArrowDown } from "lucide-react";
import { useTranslations } from "next-intl";
import { REDUCED_MOTION, useMediaQuery } from "@/lib/hooks/use-media-query";
import type { ChatMessage } from "@/types/chat";
import ChatMessageView from "./chat-message";

const FOLLOW_SLACK_PX = 48;
const JUMP_AFTER_PX = 240;

type Anchor = { first: string | null; lastUser: string | null; streaming: string | null };

export default function ChatThread({
  messages,
  streamingId,
  attachmentHref,
  canAct,
  onRetry,
  onEdit,
  modelLabel,
}: {
  messages: ChatMessage[];
  streamingId: string | null;
  attachmentHref: (id: string, variant?: "thumb") => string;
  canAct: boolean;
  onRetry: (assistantMessageId: string) => void;
  onEdit: (userMessageId: string, text: string) => void;
  modelLabel?: (model: string) => string;
}) {
  const t = useTranslations("ChatThread");
  const reduced = useMediaQuery(REDUCED_MOTION);
  const paneRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const lastTop = useRef(0);
  const seen = useRef<Anchor | null>(null);
  const handlers = useRef({ onRetry, onEdit });
  const [away, setAway] = useState(false);
  const [watch, setWatch] = useState({ streaming: streamingId, ended: 0 });

  if (watch.streaming !== streamingId) {
    setWatch({ streaming: streamingId, ended: streamingId === null ? watch.ended + 1 : watch.ended });
  }

  useLayoutEffect(() => {
    handlers.current = { onRetry, onEdit };
  });

  const retry = useCallback((id: string) => handlers.current.onRetry(id), []);
  const edit = useCallback((id: string, text: string) => handlers.current.onEdit(id, text), []);

  const first = messages[0]?.id ?? null;
  const lastUser = messages.findLast((message) => message.role === "user")?.id ?? null;
  const last = messages[messages.length - 1]?.id ?? null;
  const answer = messages.findLast((message) => message.role === "assistant");
  const announcement = watch.ended > 0 && streamingId === null && answer ? t("announce", { finish: answer.finish ?? "stop" }) : "";

  useLayoutEffect(() => {
    const pane = paneRef.current;
    const previous = seen.current;
    seen.current = { first, lastUser, streaming: streamingId };
    if (!pane) return;
    const moved =
      !previous ||
      previous.first !== first ||
      previous.lastUser !== lastUser ||
      (streamingId !== null && previous.streaming !== streamingId);
    if (!moved) return;
    follow.current = true;
    pane.scrollTop = pane.scrollHeight;
    lastTop.current = pane.scrollTop;
  }, [first, lastUser, streamingId]);

  useEffect(() => {
    const pane = paneRef.current;
    const content = contentRef.current;
    if (!pane || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!follow.current) {
        setAway(pane.scrollHeight - pane.scrollTop - pane.clientHeight > JUMP_AFTER_PX);
        return;
      }
      pane.scrollTop = pane.scrollHeight;
      lastTop.current = pane.scrollTop;
      setAway(false);
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  const onScroll = useCallback(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const distance = pane.scrollHeight - pane.scrollTop - pane.clientHeight;
    if (distance <= FOLLOW_SLACK_PX) follow.current = true;
    else if (pane.scrollTop < lastTop.current - 1) follow.current = false;
    lastTop.current = pane.scrollTop;
    setAway(!follow.current && distance > JUMP_AFTER_PX);
  }, []);

  const jump = useCallback(() => {
    const pane = paneRef.current;
    if (!pane) return;
    follow.current = true;
    setAway(false);
    pane.scrollTo({ top: pane.scrollHeight, behavior: reduced ? "auto" : "smooth" });
  }, [reduced]);

  return (
    <>
      <p role="status" className="sr-only">
        {announcement}
      </p>
      <div
        ref={paneRef}
        onScroll={onScroll}
        role="log"
        aria-label={t("log")}
        aria-busy={streamingId !== null}
        className="relative min-h-0 flex-1 overflow-y-auto"
      >
        <div ref={contentRef} className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-8 px-4 pt-6 pb-8 sm:px-6 sm:pt-8">
          {messages.map((message) => (
            <ChatMessageView
              key={message.id}
              message={message}
              streaming={message.id === streamingId}
              canAct={canAct}
              isLast={message.id === last}
              attachmentHref={attachmentHref}
              modelLabel={modelLabel}
              onRetry={retry}
              onEdit={edit}
            />
          ))}
        </div>
        <div className="pointer-events-none sticky bottom-4 flex h-0 items-end justify-center">
          {away ? (
            <div className="pointer-events-auto motion-safe:transition-opacity motion-safe:starting:opacity-0">
              <Button size="sm" variant="secondary" onPress={jump}>
                <ArrowDown size={14} aria-hidden />
                {t("jump")}
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}
