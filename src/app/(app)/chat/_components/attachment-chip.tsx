"use client";

import type { MouseEvent, ReactNode } from "react";
import { Button, Card, Pressable, Spinner } from "@heroui/react";
import {
  CircleAlert,
  File,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileType,
  X,
  type LucideIcon,
} from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import IconTile from "@/components/console/icon-tile";
import { formatBytes } from "@/lib/utils/bytes";
import type { ChatAttachment } from "@/types/chat";
import { documentKind, middleTruncate, type DocumentKind } from "./thread-view";

const NAME_CHARS = 28;

const KIND_ICONS: Record<DocumentKind, LucideIcon> = {
  pdf: FileText,
  sheet: FileSpreadsheet,
  document: FileType,
  code: FileCode,
  text: FileText,
  image: FileImage,
  generic: File,
};

const LINK_CLASS = "flex min-w-0 flex-1 items-center gap-2 rounded-lg outline-none focus-visible:status-focused";

function plainClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export default function AttachmentChip({
  attachment,
  href,
  thumbHref,
  state = "ready",
  onRemove,
  onOpen,
}: {
  attachment: ChatAttachment;
  href: string | null;
  thumbHref: string | null;
  state?: "ready" | "uploading" | "failed";
  onRemove?: () => void;
  onOpen?: () => void;
}) {
  const t = useTranslations("ChatThread.attachment");
  const format = useFormatter();
  const kind = documentKind(attachment.mimeType, attachment.name);
  const failed = state === "failed";
  const ready = state === "ready";

  const leading = thumbHref && kind === "image" && !failed ? (
    <img
      src={thumbHref}
      alt=""
      width={36}
      height={36}
      loading="lazy"
      decoding="async"
      className="size-9 shrink-0 rounded-lg object-cover"
    />
  ) : (
    <IconTile icon={failed ? CircleAlert : KIND_ICONS[kind]} tone={failed ? "danger" : "accent"} size="sm" />
  );

  const detail = ready ? (
    <span className="truncate tabular-nums">
      {t("kind", { kind })} · {formatBytes(format, attachment.size)}
    </span>
  ) : (
    <span className={`flex items-center gap-1 truncate ${failed ? "text-danger" : ""}`} aria-live="polite">
      {state === "uploading" ? <Spinner size="sm" color="current" /> : null}
      {t("state", { state })}
    </span>
  );

  const body: ReactNode = (
    <>
      {leading}
      <span className="min-w-0 flex-1 text-left">
        <span className="block truncate text-xs font-medium text-foreground" title={attachment.name}>
          {middleTruncate(attachment.name, NAME_CHARS)}
        </span>
        <span className="flex text-xs text-muted">{detail}</span>
      </span>
    </>
  );

  const label = t("open", { name: attachment.name });
  let main: ReactNode = <span className={LINK_CLASS}>{body}</span>;
  if (ready && href) {
    main = (
      <a
        href={href}
        download={onOpen ? undefined : attachment.name}
        aria-label={label}
        className={`${LINK_CLASS} cursor-pointer`}
        onClick={(event) => {
          if (!onOpen || !plainClick(event)) return;
          event.preventDefault();
          onOpen();
        }}
      >
        {body}
      </a>
    );
  } else if (ready && onOpen) {
    main = (
      <Pressable onPress={onOpen}>
        <span role="button" tabIndex={0} aria-label={label} className={`${LINK_CLASS} cursor-pointer`}>
          {body}
        </span>
      </Pressable>
    );
  }

  return (
    <Card variant="secondary" className="w-fit max-w-full min-w-0 flex-row items-center gap-1 p-1.5 sm:max-w-72">
      {main}
      {onRemove ? (
        <Button
          isIconOnly
          size="sm"
          variant="ghost"
          aria-label={t("remove", { name: attachment.name })}
          onPress={onRemove}
        >
          <X size={14} aria-hidden />
        </Button>
      ) : (
        <span className="w-1 shrink-0" />
      )}
    </Card>
  );
}
