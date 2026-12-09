"use client";

import { Autocomplete, Description, EmptyState, Header, Label, ListBox, SearchField, useFilter } from "@heroui/react";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import type { PickerItem } from "@/types/console";

export type TargetGroup = { id: string; label: string; items: PickerItem[] };

export default function TargetPicker({
  label,
  placeholder,
  description,
  groups,
  value,
  onChange,
  isDisabled,
  isRequired,
}: {
  label: string;
  placeholder?: string;
  description?: ReactNode;
  groups: TargetGroup[];
  value: string;
  onChange: (id: string) => void;
  isDisabled?: boolean;
  isRequired?: boolean;
}) {
  const t = useTranslations("Common");
  const { contains } = useFilter({ sensitivity: "base" });
  const shown = groups.filter((group) => group.items.length > 0);
  const selected = shown.flatMap((group) => group.items).find((item) => item.id === value);

  return (
    <Autocomplete
      fullWidth
      placeholder={placeholder}
      value={selected ? selected.id : null}
      onChange={(key) => {
        if (key != null) onChange(String(key));
      }}
      isDisabled={isDisabled}
      isRequired={isRequired}
    >
      <Label>{label}</Label>
      <Autocomplete.Trigger>
        <Autocomplete.Value>
          {({ defaultChildren, isPlaceholder }) =>
            isPlaceholder || !selected ? defaultChildren : <span className="truncate">{selected.label}</span>
          }
        </Autocomplete.Value>
        <Autocomplete.Indicator />
      </Autocomplete.Trigger>
      <Autocomplete.Popover>
        <Autocomplete.Filter filter={contains}>
          <SearchField autoFocus aria-label={t("search")} variant="secondary">
            <SearchField.Group>
              <SearchField.SearchIcon />
              <SearchField.Input placeholder={t("search")} />
              <SearchField.ClearButton />
            </SearchField.Group>
          </SearchField>
          <ListBox
            aria-label={label}
            className="max-h-80 overflow-y-auto"
            renderEmptyState={() => <EmptyState>{t("noResults")}</EmptyState>}
          >
            {shown.map((group) => (
              <ListBox.Section key={group.id} id={group.id}>
                <Header>{group.label}</Header>
                {group.items.map((item) => (
                  <ListBox.Item key={item.id} id={item.id} textValue={item.detail ? `${item.label} ${item.detail}` : item.label}>
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate">{item.label}</span>
                      {item.detail ? <span className="truncate text-xs text-muted">{item.detail}</span> : null}
                    </div>
                    <ListBox.ItemIndicator />
                  </ListBox.Item>
                ))}
              </ListBox.Section>
            ))}
          </ListBox>
        </Autocomplete.Filter>
      </Autocomplete.Popover>
      {description ? <Description>{description}</Description> : null}
    </Autocomplete>
  );
}
