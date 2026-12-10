"use client";

import { useEffect, useRef, type ClipboardEvent, type KeyboardEvent, type ReactNode } from "react";
import { Button, Chip, InputGroup, ProgressBar, Spinner, Tooltip } from "@heroui/react";
import { ArrowUp, Paperclip, SlidersHorizontal, Square, WifiOff } from "lucide-react";
import { useTranslations } from "next-intl";
import { useMediaQuery } from "@/lib/hooks/use-media-query";
import type { ChatLimits } from "@/types/chat";
import AttachmentChip from "./attachment-chip";
import ChatAurora from "./chat-aurora";
import { acceptAttribute, attachmentHref, COARSE_POINTER } from "./chat-view";
import type { ChatDraft } from "./use-chat";

const MAX_ROWS = 8;
const COUNTER_FROM = 0.9;

function filesOf(list: FileList | null | undefined): File[] {
  return list ? Array.from(list) : [];
}

function coarsePointer(): boolean {
  return window.matchMedia(COARSE_POINTER).matches;
}

export default function ChatComposer({
  draft,
  limits,
  isNew,
  canCompose,
  canSend,
  streaming,
  stopping,
  online,
  toolCount,
  focusSignal,
  modelPicker,
  onTextChange,
  onFiles,
  onRemoveUpload,
  onSend,
  onStop,
  onOpenTools,
}: {
  draft: ChatDraft;
  limits: ChatLimits;
  isNew: boolean;
  canCompose: boolean;
  canSend: boolean;
  streaming: boolean;
  stopping: boolean;
  online: boolean;
  toolCount: number;
  focusSignal: number;
  modelPicker?: ReactNode;
  onTextChange: (text: string) => void;
  onFiles: (files: File[]) => void;
  onRemoveUpload: (key: string) => void;
  onSend: () => void;
  onStop: () => void;
  onOpenTools: () => void;
}) {
  const t = useTranslations("Chat.composer");
  const coarse = useMediaQuery(COARSE_POINTER);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const rows = Math.min(MAX_ROWS, Math.max(1, draft.text.split("\n").length));
  const length = [...draft.text].length;
  const nearLimit = length >= limits.maxMessageChars * COUNTER_FROM;

  useEffect(() => {
    if (focusSignal > 0) area.current?.focus();
  }, [focusSignal]);

  function submit() {
    if (!canSend) return;
    onSend();
    area.current?.focus();
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey || event.altKey) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (coarsePointer() && !event.metaKey && !event.ctrlKey) return;
    event.preventDefault();
    if (!streaming) submit();
  }

  function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = filesOf(event.clipboardData?.files);
    if (!files.length) return;
    if (!event.clipboardData.types.includes("text/plain")) event.preventDefault();
    onFiles(files);
  }

  return (
    <div className="flex flex-col gap-2">
      <input
        ref={picker}
        type="file"
        multiple
        accept={acceptAttribute(limits)}
        tabIndex={-1}
        aria-hidden
        className="sr-only"
        onChange={(event) => {
          const files = filesOf(event.currentTarget.files);
          event.currentTarget.value = "";
          onFiles(files);
          area.current?.focus();
        }}
      />
      <div className="relative">
        {streaming ? (
          <div className="pointer-events-none absolute inset-x-6 -top-px">
            <ChatAurora variant="line" active />
          </div>
        ) : null}
        <InputGroup
          fullWidth
          aria-label={t("composer")}
          isDisabled={!canCompose}
          onClick={(event) => {
            if (event.target === event.currentTarget) area.current?.focus();
          }}
          className="flex flex-col items-stretch shadow-overlay"
        >
          {draft.uploads.length ? (
            <ul
              aria-label={t("attachments")}
              className="flex gap-2 px-3 pt-3 pb-1 max-sm:overflow-x-auto sm:max-h-44 sm:flex-wrap sm:overflow-y-auto"
            >
              {draft.uploads.map((upload) => {
                const ready = upload.status === "ready";
                const image = upload.attachment.kind === "image";
                return (
                  <li key={upload.key} className="flex max-w-full min-w-0 flex-col gap-1 max-sm:max-w-[85%] max-sm:shrink-0">
                    <AttachmentChip
                      attachment={upload.attachment}
                      href={ready ? attachmentHref(upload.attachment.id) : null}
                      thumbHref={upload.preview ?? (ready && image ? attachmentHref(upload.attachment.id, "thumb") : null)}
                      state={upload.status}
                      onRemove={() => {
                        onRemoveUpload(upload.key);
                        area.current?.focus();
                      }}
                    />
                    {upload.status === "uploading" ? (
                      <ProgressBar
                        size="sm"
                        aria-label={t("uploading", { name: upload.attachment.name })}
                        value={Math.round(upload.progress * 100)}
                      >
                        <ProgressBar.Track>
                          <ProgressBar.Fill />
                        </ProgressBar.Track>
                      </ProgressBar>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
          <InputGroup.TextArea
            ref={area}
            aria-label={t("label")}
            autoComplete="off"
            value={draft.text}
            rows={rows}
            maxLength={limits.maxMessageChars}
            placeholder={t("placeholder", { isNew: String(isNew) })}
            onChange={(event) => onTextChange(event.target.value)}
            onKeyDown={keyDown}
            onPaste={paste}
            className="max-h-40 min-h-11 resize-none overflow-y-auto field-sizing-content sm:max-h-60"
          />
          <div className="flex items-center gap-1 px-2 pb-2">
            <Tooltip delay={400} closeDelay={0} isDisabled={coarse}>
              <Button
                isIconOnly
                size="sm"
                variant="ghost"
                aria-label={t("attach")}
                isDisabled={!canCompose}
                onPress={() => picker.current?.click()}
              >
                <Paperclip size={16} aria-hidden />
              </Button>
              <Tooltip.Content placement="top">{t("attachHint", { count: limits.maxAttachments })}</Tooltip.Content>
            </Tooltip>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t("tools", { count: toolCount })}
              isDisabled={!canCompose}
              onPress={onOpenTools}
              className="min-w-0"
            >
              <SlidersHorizontal size={16} aria-hidden />
              <span className="hidden sm:inline">{t("toolsLabel")}</span>
              {toolCount ? (
                <Chip size="sm" variant="soft" color="accent">
                  {toolCount}
                </Chip>
              ) : null}
            </Button>
            {modelPicker ? <div className="flex min-w-0 @2xl:hidden">{modelPicker}</div> : null}
            <div className="ml-auto flex shrink-0 items-center gap-2">
              {!online ? (
                <span className="flex items-center gap-1 text-xs text-warning">
                  <WifiOff size={14} aria-hidden />
                  <span className="hidden sm:inline">{t("offline")}</span>
                </span>
              ) : nearLimit ? (
                <span className={`text-xs tabular-nums ${length >= limits.maxMessageChars ? "text-danger" : "text-muted"}`}>
                  {t("counter", { length, max: limits.maxMessageChars })}
                </span>
              ) : null}
              {streaming ? (
                <Button
                  isIconOnly
                  size="sm"
                  variant="secondary"
                  aria-label={t("stop")}
                  isPending={stopping}
                  onPress={() => {
                    onStop();
                    area.current?.focus();
                  }}
                >
                  {({ isPending }) =>
                    isPending ? <Spinner size="sm" color="current" /> : <Square size={14} aria-hidden className="fill-current" />
                  }
                </Button>
              ) : (
                <Button isIconOnly size="sm" aria-label={t("send")} isDisabled={!canSend} onPress={submit}>
                  <ArrowUp size={16} aria-hidden />
                </Button>
              )}
            </div>
          </div>
        </InputGroup>
      </div>
      <p className="hidden text-center text-xs text-muted sm:block">{t("hint")}</p>
    </div>
  );
}
