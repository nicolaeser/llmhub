"use client";

import { Button, Popover } from "@heroui/react";
import { ExternalLink, Library } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { safeHref } from "../../_components/markdown";
import { middleTruncate, type CitationItem } from "./thread-view";

const CHIP_TITLE_CHARS = 26;

function CitationChip({ citation }: { citation: CitationItem }) {
  const t = useTranslations("ChatThread.citations");
  const format = useFormatter();
  const href = citation.url ? safeHref(citation.url) : null;
  const external = href && !href.startsWith("/") ? href : null;
  return (
    <Popover>
      <Button size="sm" variant="tertiary" aria-label={t("open", { index: citation.index, title: citation.title })}>
        <span className="text-accent tabular-nums">{format.number(citation.index)}</span>
        <span className="max-w-48 truncate">{middleTruncate(citation.title, CHIP_TITLE_CHARS)}</span>
      </Button>
      <Popover.Content placement="top start" className="w-80 max-w-[calc(100vw-2rem)]">
        <Popover.Dialog className="space-y-2">
          <Popover.Heading className="flex items-start gap-2 text-sm font-semibold break-words text-foreground">
            <span className="text-accent tabular-nums">{format.number(citation.index)}</span>
            <span className="min-w-0">{citation.title}</span>
          </Popover.Heading>
          {citation.source ? (
            <p className="flex items-center gap-1.5 text-xs text-muted">
              <Library size={14} aria-hidden className="shrink-0" />
              <span className="min-w-0 truncate">{citation.source}</span>
            </p>
          ) : null}
          {citation.snippet ? (
            <p className="max-h-48 overflow-y-auto text-xs leading-5 break-words whitespace-pre-wrap text-muted">
              {citation.snippet}
            </p>
          ) : null}
          {external ? (
            <a
              href={external}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-1 text-xs text-accent underline underline-offset-2"
            >
              <ExternalLink size={14} aria-hidden />
              {t("visit")}
            </a>
          ) : null}
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}

export default function CitationList({ citations }: { citations: readonly CitationItem[] }) {
  const t = useTranslations("ChatThread.citations");
  if (!citations.length) return null;
  return (
    <section aria-label={t("label")} className="space-y-2">
      <p className="text-xs font-medium text-muted">{t("label")}</p>
      <ul className="flex flex-wrap gap-1.5">
        {citations.map((citation) => (
          <li key={citation.index} className="min-w-0">
            <CitationChip citation={citation} />
          </li>
        ))}
      </ul>
    </section>
  );
}
