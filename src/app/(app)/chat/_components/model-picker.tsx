"use client";

import { createElement, useEffect, useMemo, useRef, useState } from "react";
import {
  Autocomplete,
  Button,
  Chip,
  Drawer,
  EmptyState,
  Header,
  ListBox,
  Popover,
  SearchField,
  ToggleButton,
  ToggleButtonGroup,
  useFilter,
} from "@heroui/react";
import {
  Brain,
  Boxes,
  Check,
  ChevronDown,
  ImageIcon,
  ImageOff,
  KeyRound,
  Layers,
  ScanText,
  TicketCheck,
  TriangleAlert,
  Wrench,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { kindIcon } from "@/components/providers/kind-icons";
import { BELOW_MD, useMediaQuery } from "@/lib/hooks/use-media-query";
import type { ChatModel } from "@/types/chat";
import { COARSE_POINTER } from "./chat-view";
import { modelGroups, modelHints, modelSearchText, needsId, sharedLabels, type ModelFilter } from "./model-view";

const FILTERS = ["all", "subscription", "api"] as const;
const FILTER_ICONS = { all: Layers, subscription: TicketCheck, api: KeyRound };

function VendorIcon({ vendor, size = 14 }: { vendor: string | null; size?: number }) {
  const name = vendor?.trim().toLowerCase();
  const icon = name ? kindIcon(name === "google" ? "gemini" : name) : Boxes;
  return createElement(icon, { size, "aria-hidden": true, className: "shrink-0 text-accent" });
}

function revealSelected(pane: HTMLElement | null) {
  const item = pane?.querySelector<HTMLElement>('[aria-selected="true"]');
  if (!pane) return;
  if (!item) {
    pane.scrollTop = 0;
    return;
  }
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
  const route = t("route", { route: model.route });
  const hints = modelHints(model);
  return (
    <ListBox.Item id={model.id} textValue={modelSearchText(model, route)} className="group">
      <div className="flex min-w-0 flex-1 flex-col gap-1 py-1">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="min-w-0 text-sm font-medium break-words text-foreground group-aria-selected:text-accent">{model.label}</span>
          <Chip size="sm" variant="soft" color={model.route === "subscription" ? "accent" : "default"}>
            {route}
          </Chip>
        </div>
        {showId ? <span className="font-mono text-xs break-words text-muted">{model.id}</span> : null}
        {model.contextTokens || hints.length ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted md:gap-x-3">
            {model.contextTokens ? (
              <span className="inline-flex items-center gap-1 tabular-nums">
                <ScanText size={14} aria-hidden className="hidden md:block" />
                {t("context", { tokens: model.contextTokens })}
              </span>
            ) : null}
            {hints.map(({ capability, has }) => {
              const Icon = capability === "reasoning" ? Brain : capability === "tools" ? Wrench : has ? ImageIcon : ImageOff;
              return (
                <span key={capability} className="inline-flex items-center gap-1">
                  <Icon size={14} aria-hidden />
                  {t("hint", { capability, has: String(has) })}
                </span>
              );
            })}
          </div>
        ) : null}
      </div>
      <ListBox.ItemIndicator>
        {({ isSelected }) => (isSelected ? <Check size={16} aria-hidden className="text-accent" /> : null)}
      </ListBox.ItemIndicator>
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
  const [filter, setFilter] = useState<ModelFilter>("all");
  const pane = useRef<HTMLDivElement>(null);
  const { contains } = useFilter({ sensitivity: "base" });
  const mixed = models.some((item) => item.route === "api") && models.some((item) => item.route === "subscription");
  const active = mixed ? filter : "all";
  const groups = useMemo(() => modelGroups(models, active), [models, active]);
  const shared = useMemo(() => sharedLabels(models), [models]);
  const current = models.find((model) => model.id === value);
  const missing = Boolean(value && !current);
  const shown = current?.label ?? value ?? t("none");
  const grouped = groups.some((group) => group.vendor !== null);

  function changeOpen(next: boolean) {
    if (next) setFilter("all");
    setOpen(next);
  }

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => revealSelected(pane.current));
    return () => cancelAnimationFrame(frame);
  }, [open, active]);

  const trigger = (
    <Button
      size="sm"
      variant="secondary"
      isDisabled={isDisabled || models.length === 0}
      aria-label={t("open", { model: current ? t("routed", { route: current.route, label: shown }) : shown, missing: String(missing) })}
      aria-haspopup="dialog"
      onPress={sheet ? () => changeOpen(true) : undefined}
      className={`max-w-72 min-w-0 ${className ?? ""}`}
    >
      {missing ? (
        <TriangleAlert size={16} aria-hidden className="shrink-0 text-warning" />
      ) : (
        <VendorIcon vendor={current?.provider ?? null} size={16} />
      )}
      <span className="flex min-w-0 flex-col items-start text-start md:flex-row md:items-center md:gap-2">
        <span className="max-w-full truncate leading-4">{shown}</span>
        {current ? <span className="shrink-0 text-xs leading-3 text-muted">{t("route", { route: current.route })}</span> : null}
      </span>
      <ChevronDown size={14} aria-hidden className={`shrink-0 text-muted motion-safe:transition-transform ${open ? "rotate-180" : ""}`} />
    </Button>
  );

  const missingNote = missing ? <p className="px-2 text-xs break-words text-warning">{t("missing", { model: value ?? "" })}</p> : null;

  const controls = (
    <div className="flex flex-col gap-2">
      {missingNote}
      <SearchField autoFocus={!coarse} aria-label={t("search")} variant="secondary" fullWidth>
        <SearchField.Group>
          <SearchField.SearchIcon />
          <SearchField.Input autoComplete="off" placeholder={t("search")} />
          <SearchField.ClearButton />
        </SearchField.Group>
      </SearchField>
      {mixed ? (
        <ToggleButtonGroup
          aria-label={t("filter")}
          selectionMode="single"
          selectedKeys={[active]}
          disallowEmptySelection
          fullWidth
          size="sm"
          onSelectionChange={(keys) => {
            const next = FILTERS.find((key) => keys.has(key));
            if (next) setFilter(next);
          }}
        >
          {FILTERS.map((route, index) => {
            const Icon = FILTER_ICONS[route];
            return (
              <ToggleButton key={route} id={route}>
                {index > 0 ? <ToggleButtonGroup.Separator /> : null}
                <Icon size={14} aria-hidden />
                {t("route", { route })}
              </ToggleButton>
            );
          })}
        </ToggleButtonGroup>
      ) : null}
    </div>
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
      {groups.map((group) => {
        const items = group.models.map((model) => <ModelItem key={model.id} model={model} showId={needsId(model, shared)} />);
        if (!grouped) return items;
        return (
          <ListBox.Section key={group.id} id={group.id}>
            <Header className="flex items-center gap-1.5">
              <VendorIcon vendor={group.vendor} />
              <span className="min-w-0 break-words">{group.vendor ?? t("otherProvider")}</span>
            </Header>
            {items}
          </ListBox.Section>
        );
      })}
    </ListBox>
  );

  if (sheet) {
    return (
      <>
        {trigger}
        <Drawer.Backdrop variant="blur" isOpen={open} onOpenChange={changeOpen}>
          <Drawer.Content placement="bottom">
            <Drawer.Dialog aria-label={t("title")} className="h-[85vh] max-h-full">
              <Drawer.Handle />
              <Drawer.CloseTrigger aria-label={tCommon("close")} />
              <Autocomplete.Filter filter={contains}>
                <Drawer.Header>
                  <Drawer.Heading className="pr-10">{t("title")}</Drawer.Heading>
                  {controls}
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
    <Popover isOpen={open} onOpenChange={changeOpen}>
      {trigger}
      <Popover.Content placement="bottom start" className="w-[28rem] max-w-[calc(100vw-2rem)]">
        <Popover.Dialog aria-label={t("title")} className="flex flex-col gap-2 p-3">
          <Autocomplete.Filter filter={contains}>
            {controls}
            <div ref={pane} className="relative max-h-[min(26rem,60vh)] overflow-y-auto">
              {options}
            </div>
          </Autocomplete.Filter>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
