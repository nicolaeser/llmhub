"use client";

import { useState } from "react";
import {
  Autocomplete,
  Button,
  Chip,
  EmptyState,
  Header,
  ListBox,
  Popover,
  SearchField,
  useFilter,
} from "@heroui/react";
import { ChevronDown, TriangleAlert } from "lucide-react";
import { useTranslations } from "next-intl";
import { useMediaQuery } from "@/lib/hooks/use-media-query";
import type { ChatModel } from "@/types/chat";
import { COARSE_POINTER } from "./chat-view";

const CAPABILITIES = ["vision", "tools", "reasoning"] as const;

type ProviderGroup = { id: string; provider: string | null; models: ChatModel[] };

function byProvider(models: readonly ChatModel[]): ProviderGroup[] {
  const groups = new Map<string, ProviderGroup>();
  for (const model of models) {
    const id = model.provider ?? "";
    const group = groups.get(id) ?? { id: `provider:${id}`, provider: model.provider, models: [] };
    group.models.push(model);
    groups.set(id, group);
  }
  return [...groups.values()];
}

function ModelItem({ model, showProvider }: { model: ChatModel; showProvider: boolean }) {
  const t = useTranslations("Chat.model");
  const known = CAPABILITIES.filter((capability) => model[capability] === true);
  const detail = [
    showProvider ? model.provider : null,
    model.label !== model.id ? model.id : null,
    model.contextTokens ? t("context", { tokens: model.contextTokens }) : null]
    .filter(Boolean)
    .join(" · ");
  return (
    <ListBox.Item id={model.id} textValue={`${model.label} ${model.id} ${model.provider ?? ""}`}>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="truncate text-sm text-foreground">{model.label}</span>
        {detail ? <span className="truncate text-xs text-muted">{detail}</span> : null}
        {known.length ? (
          <span className="flex flex-wrap gap-1">
            {known.map((capability) => (
              <Chip key={capability} size="sm" variant="soft">
                {t("capability", { capability })}
              </Chip>
            ))}
          </span>
        ) : null}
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
  const [open, setOpen] = useState(false);
  const { contains } = useFilter({ sensitivity: "base" });
  const current = models.find((model) => model.id === value);
  const missing = Boolean(value && !current);
  const groups = byProvider(models);
  const shown = current?.label ?? value ?? t("none");

  return (
    <Popover isOpen={open} onOpenChange={setOpen}>
      <Button
        size="sm"
        variant="ghost"
        isDisabled={isDisabled || models.length === 0}
        aria-label={t("open", { model: shown, missing: String(missing) })}
        className={`min-w-0 ${className ?? ""}`}
      >
        {missing ? <TriangleAlert size={14} aria-hidden className="shrink-0 text-warning" /> : null}
        <span className="truncate">{shown}</span>
        <ChevronDown size={14} aria-hidden className="shrink-0 text-muted" />
      </Button>
      <Popover.Content placement="bottom start" className="w-80 max-w-[calc(100vw-2rem)]">
        <Popover.Dialog aria-label={t("title")} className="flex flex-col gap-2 p-2">
          {missing ? <p className="px-2 pt-1 text-xs text-warning">{t("missing", { model: value ?? "" })}</p> : null}
          <Autocomplete.Filter filter={contains}>
            <SearchField autoFocus={!coarse} aria-label={t("search")} variant="secondary">
              <SearchField.Group>
                <SearchField.SearchIcon />
                <SearchField.Input autoComplete="off" placeholder={t("search")} />
                <SearchField.ClearButton />
              </SearchField.Group>
            </SearchField>
            <ListBox
              aria-label={t("title")}
              selectionMode="single"
              disallowEmptySelection
              selectedKeys={current ? [current.id] : []}
              onSelectionChange={(keys) => {
                if (keys === "all") return;
                const [next] = [...keys];
                if (next === undefined) return;
                setOpen(false);
                if (String(next) !== value) onChange(String(next));
              }}
              renderEmptyState={() => <EmptyState>{tCommon("noResults")}</EmptyState>}
              className="max-h-80 overflow-y-auto"
            >
              {groups.length > 1
                ? groups.map((group) => (
                    <ListBox.Section key={group.id} id={group.id}>
                      <Header>{group.provider ?? t("otherProvider")}</Header>
                      {group.models.map((model) => (
                        <ModelItem key={model.id} model={model} showProvider={false} />
                      ))}
                    </ListBox.Section>
                  ))
                : models.map((model) => <ModelItem key={model.id} model={model} showProvider />)}
            </ListBox>
          </Autocomplete.Filter>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
