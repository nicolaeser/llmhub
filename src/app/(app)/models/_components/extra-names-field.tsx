"use client";

import { Button, Card, Description, Input, Label, Separator, Switch, TextField } from "@heroui/react";
import { Plus, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { extraNamesOf, MAX_EXTRA_NAMES } from "@/lib/gateway/catalog/model-names";

export default function ExtraNamesField({
  names,
  hiddenNames,
  draft,
  isDisabled,
  onDraftChange,
  onAdd,
  onRemove,
  onToggleListed,
}: {
  names: readonly string[];
  hiddenNames: readonly string[];
  draft: string;
  isDisabled: boolean;
  onDraftChange: (value: string) => void;
  onAdd: (value: string) => void;
  onRemove: (name: string) => void;
  onToggleListed: (name: string, listed: boolean) => void;
}) {
  const t = useTranslations("Models");
  const hidden = new Set(hiddenNames);
  const atLimit = names.length >= MAX_EXTRA_NAMES;
  const pendingNames = extraNamesOf(draft);

  return (
    <div className="space-y-3">
      <TextField fullWidth value={draft} onChange={onDraftChange} isDisabled={isDisabled || atLimit}>
        <Label>{t("fields.extraNames")}</Label>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            placeholder="claude-haiku-5.5"
            className="min-w-0 flex-1"
            onKeyDown={(event) => {
              if (event.key !== "Enter" || !pendingNames.length) return;
              event.preventDefault();
              onAdd(draft);
            }}
          />
          <Button
            variant="secondary"
            className="shrink-0"
            isDisabled={isDisabled || !pendingNames.length || atLimit}
            onPress={() => onAdd(draft)}
          >
            <Plus size={14} aria-hidden />
            {t("fields.extraNameAdd")}
          </Button>
        </div>
        <Description>{t("fields.extraNamesHint")}</Description>
      </TextField>
      {names.length ? (
        <Card variant="secondary">
          <Card.Content className="space-y-2">
            {names.map((name, index) => {
              const listed = !hidden.has(name);
              return (
                <div key={name} className="space-y-2">
                  {index > 0 ? <Separator /> : null}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 flex-1 font-mono text-xs break-words text-foreground">{name}</span>
                    <div className="flex shrink-0 items-center gap-2">
                      <Switch
                        size="sm"
                        isSelected={listed}
                        onChange={(selected) => onToggleListed(name, selected)}
                        isDisabled={isDisabled}
                        aria-label={t("fields.extraNameShowInListsFor", { name })}
                      >
                        <Switch.Content>
                          <Switch.Control>
                            <Switch.Thumb />
                          </Switch.Control>
                          <Label className="text-xs text-muted">{t("fields.extraNameShowInLists")}</Label>
                        </Switch.Content>
                      </Switch>
                      <Button
                        size="sm"
                        variant="ghost"
                        isIconOnly
                        isDisabled={isDisabled}
                        aria-label={t("fields.extraNameRemove", { name })}
                        onPress={() => onRemove(name)}
                      >
                        <X size={14} aria-hidden />
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </Card.Content>
        </Card>
      ) : null}
    </div>
  );
}
