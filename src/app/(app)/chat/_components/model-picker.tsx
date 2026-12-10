"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Autocomplete,
  Button,
  Drawer,
  EmptyState,
  Header,
  ListBox,
  Popover,
  SearchField,
  useFilter,
} from "@heroui/react";
import { ChevronDown, TriangleAlert } from "lucide-react";
import { useTranslations } from "next-intl";
import { BELOW_MD, useMediaQuery } from "@/lib/hooks/use-media-query";
import type { ChatModel } from "@/types/chat";
import { COARSE_POINTER } from "./chat-view";
import { modelGroups, modelHints, modelSearchText, needsId, sharedLabels } from "./model-view";

function revealSelected(pane: HTMLElement | null) {
  const item = pane?.querySelector<HTMLElement>('[aria-selected="true"]');
  if (!pane || !item) return;
  let top = 0;
  let node: HTMLElement | null = item;
  while (node && node !== pane) {
    top += node.offsetTop;
    node = node.offsetParent instanceof HTMLElement ? node.offsetParent : null;
  }
  if (node !== pane) return;
  pane.scrollTop = top - (pane.clientHeight - item.offsetHeight) / 2;
}

function ModelItem({ model, showId }: { model: ChatModel; showId: boolean }) {
  const t = useTranslations("Chat.model");
  const facts = [
    ...modelHints(model).map((hint) => t("hint", { capability: hint.capability, has: String(hint.has) })),
    ...(model.contextTokens ? [t("context", { tokens: model.contextTokens })] : []),
  ];
  return (
    <ListBox.Item id={model.id} textValue={modelSearchText(model)}>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm break-words text-foreground">{model.label}</span>
        {showId ? <span className="font-mono text-xs break-all text-muted">{model.id}</span> : null}
        {facts.length ? <span className="text-xs text-muted">{facts.join(" · ")}</span> : null}
      </div>
      <ListBox.ItemIndicator />
    </ListBox.Item>
  );
}

export default function ModelPicker({
  models,
  value,
  onChange,
  isDisabled = false,
  className,
}: {
  models: readonly ChatModel[];
  value: string | null;
  onChange: (id: string) => void;
  isDisabled?: boolean;
  className?: string;
}) {
  const t = useTranslations("Chat.model");
  const tCommon = useTranslations("Common");
  const coarse = useMediaQuery(COARSE_POINTER);
  const sheet = useMediaQuery(BELOW_MD);
  const [open, setOpen] = useState(false);
  const pane = useRef<HTMLDivElement>(null);
  const { contains } = useFilter({ sensitivity: "base" });
  const groups = useMemo(() => modelGroups(models), [models]);
  const shared = useMemo(() => sharedLabels(models), [models]);
  const current = models.find((model) => model.id === value);
  const missing = Boolean(value && !current);
  const shown = current?.label ?? value ?? t("none");
  const grouped = groups.some((group) => group.vendor !== null);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => revealSelected(pane.current));
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const trigger = (
    <Button
      size="sm"
      variant="ghost"
      isDisabled={isDisabled || models.length === 0}
      aria-label={t("open", { model: shown, missing: String(missing) })}
      aria-haspopup="dialog"
      onPress={sheet ? () => setOpen(true) : undefined}
      className={`max-w-64 min-w-0 ${className ?? ""}`}
    >
      {missing ? <TriangleAlert size={14} aria-hidden className="shrink-0 text-warning" /> : null}
      <span className="truncate">{shown}</span>
      <ChevronDown size={14} aria-hidden className="shrink-0 text-muted" />
    </Button>
  );

  const missingNote = missing ? <p className="px-2 text-xs break-words text-warning">{t("missing", { model: value ?? "" })}</p> : null;

  const search = (
    <SearchField autoFocus={!coarse} aria-label={t("search")} variant="secondary" fullWidth>
      <SearchField.Group>
        <SearchField.SearchIcon />
        <SearchField.Input autoComplete="off" placeholder={t("search")} />
        <SearchField.ClearButton />
      </SearchField.Group>
    </SearchField>
  );

  const options = (
    <ListBox
      aria-label={t("title")}
      selectionMode="single"
      selectedKeys={current ? [current.id] : []}
      onSelectionChange={(keys) => {
        if (keys === "all") return;
        const [next] = [...keys];
        setOpen(false);
        if (next !== undefined && String(next) !== value) onChange(String(next));
      }}
      renderEmptyState={() => <EmptyState>{tCommon("noResults")}</EmptyState>}
    >
      {grouped
        ? groups.map((group) => (
            <ListBox.Section key={group.id} id={group.id}>
              <Header>{group.vendor ?? t("otherProvider")}</Header>
              {group.models.map((model) => (
                <ModelItem key={model.id} model={model} showId={needsId(model, shared)} />
              ))}
            </ListBox.Section>
          ))
        : groups.flatMap((group) =>
            group.models.map((model) => <ModelItem key={model.id} model={model} showId={needsId(model, shared)} />),
          )}
    </ListBox>
  );

  if (sheet) {
    return (
      <>
        {trigger}
        <Drawer.Backdrop variant="blur" isOpen={open} onOpenChange={setOpen}>
          <Drawer.Content placement="bottom">
            <Drawer.Dialog aria-label={t("title")} className="h-[85vh] max-h-full">
              <Drawer.Handle />
              <Drawer.CloseTrigger aria-label={tCommon("close")} />
              <Autocomplete.Filter filter={contains}>
                <Drawer.Header>
                  <Drawer.Heading className="pr-10">{t("title")}</Drawer.Heading>
                  {missingNote}
                  {search}
                </Drawer.Header>
                <Drawer.Body ref={pane} className="relative">
                  {options}
                </Drawer.Body>
              </Autocomplete.Filter>
            </Drawer.Dialog>
          </Drawer.Content>
        </Drawer.Backdrop>
      </>
    );
  }

  return (
    <Popover isOpen={open} onOpenChange={setOpen}>
      {trigger}
      <Popover.Content placement="bottom start" className="w-96 max-w-[calc(100vw-2rem)]">
        <Popover.Dialog aria-label={t("title")} className="flex flex-col gap-2 p-2">
          {missingNote}
          <Autocomplete.Filter filter={contains}>
            {search}
            <div ref={pane} className="relative max-h-[min(26rem,60vh)] overflow-y-auto">
              {options}
            </div>
          </Autocomplete.Filter>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
