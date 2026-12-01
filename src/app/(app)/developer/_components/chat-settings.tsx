"use client";

import { Button, Description, Disclosure, Label, Switch, TextArea } from "@heroui/react";
import { LibraryBig, Trash } from "lucide-react";
import { useTranslations } from "next-intl";
import MultiPicker from "@/components/console/multi-picker";
import SearchSelect from "@/components/console/search-select";
import type { PlaygroundKnowledgeBase } from "@/types/playground";

const MAX_PLAYGROUND_STORES = 10;

export type PlaygroundKnowledgeControls = {
  bases: PlaygroundKnowledgeBase[];
  enabled: boolean;
  selected: string[];
  onEnabledChange: (enabled: boolean) => void;
  onSelectedChange: (ids: string[]) => void;
};

export default function ChatSettings({
  models,
  model,
  system,
  toolsJson,
  pending,
  onModelChange,
  onSystemChange,
  onToolsChange,
  onClear,
  knowledge,
}: {
  models: string[];
  model: string;
  system: string;
  toolsJson: string;
  pending: boolean;
  onModelChange: (model: string) => void;
  onSystemChange: (value: string) => void;
  onToolsChange: (value: string) => void;
  onClear: () => void;
  knowledge: PlaygroundKnowledgeControls;
}) {
  const t = useTranslations("Playground");
  return (
    <>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <SearchSelect
          label={t("model")}
          placeholder={models.length ? t("pickModel") : t("noModels")}
          items={models.map((m) => ({ id: m, label: m }))}
          value={model}
          onChange={onModelChange}
          isDisabled={!models.length}
          className="min-w-44 flex-1"
        />
        <Button variant="ghost" aria-label={t("clear")} isDisabled={pending} onPress={onClear}>
          <Trash size={14} aria-hidden />
          {t("clear")}
        </Button>
      </div>
      <Disclosure className="mb-3" defaultExpanded={Boolean(system)}>
        <Disclosure.Heading level={2}>
          <Disclosure.Trigger className="flex w-full items-center justify-between text-sm text-muted">
            {t("system")}
            <Disclosure.Indicator />
          </Disclosure.Trigger>
        </Disclosure.Heading>
        <Disclosure.Content>
          <Disclosure.Body className="space-y-2 pt-2">
            <p className="text-xs text-muted">{t("systemHint")}</p>
            <TextArea
              fullWidth
              aria-label={t("system")}
              value={system}
              onChange={(e) => onSystemChange(e.target.value)}
              placeholder={t("systemPlaceholder")}
              className="min-h-24"
            />
          </Disclosure.Body>
        </Disclosure.Content>
      </Disclosure>
      {knowledge.bases.length ? (
        <Disclosure className="mb-3" defaultExpanded={knowledge.enabled}>
          <Disclosure.Heading level={2}>
            <Disclosure.Trigger className="flex w-full items-center justify-between text-sm text-muted">
              <span className="flex items-center gap-2">
                <LibraryBig size={14} aria-hidden />
                {t("knowledge.title")}
                {knowledge.enabled && knowledge.selected.length ? (
                  <span className="text-xs text-accent">{t("knowledge.active", { count: knowledge.selected.length })}</span>
                ) : null}
              </span>
              <Disclosure.Indicator />
            </Disclosure.Trigger>
          </Disclosure.Heading>
          <Disclosure.Content>
            <Disclosure.Body className="space-y-3 pt-2">
              <Switch isSelected={knowledge.enabled} onChange={knowledge.onEnabledChange} isDisabled={pending}>
                <Switch.Content>
                  <Switch.Control>
                    <Switch.Thumb />
                  </Switch.Control>
                  <span className="flex min-w-0 flex-col">
                    <Label>{t("knowledge.toggle")}</Label>
                    <Description>{t("knowledge.toggleHint")}</Description>
                  </span>
                </Switch.Content>
              </Switch>
              {knowledge.enabled ? (
                <MultiPicker
                  label={t("knowledge.bases")}
                  placeholder={t("knowledge.basesPlaceholder")}
                  searchLabel={t("knowledge.basesPlaceholder")}
                  emptyLabel={t("knowledge.basesEmpty")}
                  items={knowledge.bases.map((base) => ({ id: base.id, label: base.name || base.id, detail: base.orgName || base.id }))}
                  selected={knowledge.selected}
                  onChange={(ids) => knowledge.onSelectedChange(ids.slice(0, MAX_PLAYGROUND_STORES))}
                  isDisabled={pending}
                />
              ) : null}
            </Disclosure.Body>
          </Disclosure.Content>
        </Disclosure>
      ) : null}
      <Disclosure className="mb-3" defaultExpanded={Boolean(toolsJson)}>
        <Disclosure.Heading level={2}>
          <Disclosure.Trigger className="flex w-full items-center justify-between text-sm text-muted">
            {t("tools")}
            <Disclosure.Indicator />
          </Disclosure.Trigger>
        </Disclosure.Heading>
        <Disclosure.Content>
          <Disclosure.Body className="space-y-2 pt-2">
            <p className="text-xs text-muted">{t("toolsHint")}</p>
            <TextArea
              fullWidth
              aria-label={t("tools")}
              value={toolsJson}
              onChange={(e) => onToolsChange(e.target.value)}
              placeholder={t("toolsPlaceholder")}
              className="min-h-24 font-mono text-xs"
            />
          </Disclosure.Body>
        </Disclosure.Content>
      </Disclosure>
    </>
  );
}
