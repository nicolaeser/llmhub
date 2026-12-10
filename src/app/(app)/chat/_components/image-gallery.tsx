"use client";

import { useCallback, useState, type MouseEvent } from "react";
import { ImageOff } from "lucide-react";
import { useTranslations } from "next-intl";
import ImageLightbox from "./image-lightbox";
import { fitBox, galleryColumns, type GalleryItem } from "./thread-view";

const SINGLE_WIDTH = 448;
const SINGLE_HEIGHT = 384;
const THUMB_PX = 512;
const COMPACT_PX = 112;

const GRID_COLUMNS = { 1: "grid-cols-1", 2: "grid-cols-2", 3: "grid-cols-2 sm:grid-cols-3" } as const;

const TILE_LINK = "group block rounded-xl outline-none focus-visible:status-focused";
const TILE_IMAGE = "rounded-xl bg-default ring-1 ring-border motion-safe:transition-opacity group-hover:opacity-90";
const TILE_MISSING = "flex flex-col items-center justify-center gap-1.5 rounded-xl bg-default p-2 text-center text-xs text-muted ring-1 ring-border";

function plainClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export default function ImageGallery({
  items,
  attachmentHref,
  compact = false,
}: {
  items: readonly GalleryItem[];
  attachmentHref: (id: string, variant?: "thumb") => string;
  compact?: boolean;
}) {
  const t = useTranslations("ChatThread.image");
  const [view, setView] = useState({ index: 0, open: false });
  const [missing, setMissing] = useState<ReadonlySet<string>>(() => new Set());
  const onIndex = useCallback((index: number) => setView({ index, open: true }), []);
  const onClose = useCallback(() => setView((current) => ({ ...current, open: false })), []);

  const columns = galleryColumns(items.length);
  const single = !compact && columns === 1 ? items[0] : null;
  const singleBox = single ? fitBox(single.attachment.width, single.attachment.height, SINGLE_WIDTH, SINGLE_HEIGHT) : null;

  const tile = (item: GalleryItem, index: number) => {
    const name = item.attachment.name;
    const alt = t("alt", { hasPrompt: String(Boolean(item.prompt)), prompt: item.prompt ?? "", name });
    const key = `${item.attachment.id}-${index}`;
    const onError = () => setMissing((current) => new Set(current).add(item.attachment.id));
    if (missing.has(item.attachment.id)) {
      const box = compact ? "size-24 sm:size-28" : singleBox ? "h-32 w-56 max-w-full" : "aspect-square w-full";
      return (
        <span key={key} role="img" aria-label={t("missing", { name })} className={`${TILE_MISSING} ${box}`}>
          <ImageOff size={16} aria-hidden />
          <span className="line-clamp-2 break-words">{t("missingShort")}</span>
        </span>
      );
    }
    let image;
    if (singleBox) {
      image = (
        <img
          src={attachmentHref(item.attachment.id, "thumb")}
          alt={alt}
          width={singleBox.width}
          height={singleBox.height}
          loading="lazy"
          decoding="async"
          onError={onError}
          className={`block h-auto max-w-full object-cover ${TILE_IMAGE}`}
        />
      );
    } else if (compact) {
      image = (
        <img
          src={attachmentHref(item.attachment.id, "thumb")}
          alt={alt}
          width={COMPACT_PX}
          height={COMPACT_PX}
          loading="lazy"
          decoding="async"
          onError={onError}
          className={`block size-24 object-cover sm:size-28 ${TILE_IMAGE}`}
        />
      );
    } else {
      image = (
        <img
          src={attachmentHref(item.attachment.id, "thumb")}
          alt={alt}
          width={THUMB_PX}
          height={THUMB_PX}
          loading="lazy"
          decoding="async"
          onError={onError}
          className={`block aspect-square h-auto w-full object-cover ${TILE_IMAGE}`}
        />
      );
    }
    return (
      <a
        key={key}
        href={attachmentHref(item.attachment.id)}
        aria-label={t("open", { name })}
        className={compact || singleBox ? `${TILE_LINK} w-fit max-w-full` : TILE_LINK}
        onClick={(event) => {
          if (!plainClick(event)) return;
          event.preventDefault();
          onIndex(index);
        }}
      >
        {image}
      </a>
    );
  };

  return (
    <>
      {compact ? (
        <div className="flex flex-wrap justify-end gap-2">{items.map(tile)}</div>
      ) : single ? (
        <figure className="space-y-2">
          {tile(single, 0)}
          {single.prompt ? (
            <figcaption className="line-clamp-2 max-w-md text-xs text-muted">{single.prompt}</figcaption>
          ) : null}
        </figure>
      ) : (
        <div className={`grid max-w-xl gap-2 ${GRID_COLUMNS[columns]}`}>{items.map(tile)}</div>
      )}
      <ImageLightbox
        items={items}
        index={view.index}
        isOpen={view.open}
        onIndex={onIndex}
        onClose={onClose}
        attachmentHref={attachmentHref}
      />
    </>
  );
}
