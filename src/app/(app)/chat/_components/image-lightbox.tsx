"use client";

import { useEffect, useState } from "react";
import { Button, Modal, buttonVariants } from "@heroui/react";
import { ChevronLeft, ChevronRight, Download, ImageOff } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { fitBox, type GalleryItem } from "./thread-view";

const VIEW_WIDTH = 1024;
const VIEW_HEIGHT = 560;

export default function ImageLightbox({
  items,
  index,
  isOpen,
  onIndex,
  onClose,
  attachmentHref,
}: {
  items: readonly GalleryItem[];
  index: number;
  isOpen: boolean;
  onIndex: (index: number) => void;
  onClose: () => void;
  attachmentHref: (id: string, variant?: "thumb") => string;
}) {
  const t = useTranslations("ChatThread.image");
  const format = useFormatter();
  const count = items.length;
  const current = items[index] ?? null;
  const [missing, setMissing] = useState<ReadonlySet<string>>(() => new Set());
  const gone = current ? missing.has(current.attachment.id) : false;

  useEffect(() => {
    if (!isOpen || count < 2) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft") onIndex((index - 1 + count) % count);
      else if (event.key === "ArrowRight") onIndex((index + 1) % count);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, index, count, onIndex]);

  const box = current ? fitBox(current.attachment.width, current.attachment.height, VIEW_WIDTH, VIEW_HEIGHT) : null;
  const full = current ? attachmentHref(current.attachment.id) : "";

  return (
    <Modal.Backdrop
      variant="blur"
      isOpen={isOpen && current !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Container>
        <Modal.Dialog className="max-w-5xl">
          {current && box ? (
            <>
              <Modal.CloseTrigger aria-label={t("close")} />
              <Modal.Header className="pr-10">
                <Modal.Heading>{t("title", { index: index + 1, count })}</Modal.Heading>
                {current.prompt ? (
                  <p className="max-h-24 overflow-y-auto text-sm break-words whitespace-pre-wrap text-muted">
                    <span className="font-medium text-foreground">{t("prompt")}: </span>
                    {current.prompt}
                  </p>
                ) : (
                  <p className="truncate text-sm text-muted">{current.attachment.name}</p>
                )}
              </Modal.Header>
              <Modal.Body>
                {gone ? (
                  <p className="flex h-48 flex-col items-center justify-center gap-2 rounded-xl bg-default text-sm text-muted">
                    <ImageOff size={20} aria-hidden />
                    {t("missing", { name: current.attachment.name })}
                  </p>
                ) : (
                  <img
                    key={current.attachment.id}
                    src={full}
                    alt={t("alt", {
                      hasPrompt: String(Boolean(current.prompt)),
                      prompt: current.prompt ?? "",
                      name: current.attachment.name,
                    })}
                    width={box.width}
                    height={box.height}
                    decoding="async"
                    onError={() => setMissing((known) => new Set(known).add(current.attachment.id))}
                    className="mx-auto block h-auto max-h-[70vh] max-w-full rounded-xl bg-default object-contain"
                  />
                )}
              </Modal.Body>
              <Modal.Footer className="justify-between">
                {count > 1 ? (
                  <div className="flex items-center gap-1">
                    <Button
                      isIconOnly
                      size="sm"
                      variant="secondary"
                      aria-label={t("previous")}
                      onPress={() => onIndex((index - 1 + count) % count)}
                    >
                      <ChevronLeft size={16} aria-hidden />
                    </Button>
                    <span className="min-w-12 text-center text-xs text-muted tabular-nums" aria-hidden>
                      {format.number(index + 1)} / {format.number(count)}
                    </span>
                    <Button
                      isIconOnly
                      size="sm"
                      variant="secondary"
                      aria-label={t("next")}
                      onPress={() => onIndex((index + 1) % count)}
                    >
                      <ChevronRight size={16} aria-hidden />
                    </Button>
                  </div>
                ) : (
                  <span />
                )}
                {gone ? null : (
                  <a href={full} download={current.attachment.name} className={buttonVariants({ size: "sm", variant: "secondary" })}>
                    <Download size={14} aria-hidden />
                    {t("download")}
                  </a>
                )}
              </Modal.Footer>
            </>
          ) : null}
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
