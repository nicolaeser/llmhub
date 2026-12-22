"use client";

import { ToggleButton, ToggleButtonGroup } from "@heroui/react";

export default function ConnectStatsToggle<T extends string | number>({
  label,
  options,
  selected,
  labelOf,
  onSelect,
}: {
  label: string;
  options: readonly T[];
  selected: T;
  labelOf: (option: T) => string;
  onSelect: (option: T) => void;
}) {
  return (
    <ToggleButtonGroup
      size="sm"
      selectionMode="single"
      disallowEmptySelection
      aria-label={label}
      selectedKeys={[String(selected)]}
      onSelectionChange={(keys) => {
        const next = options.find((option) => keys.has(String(option)));
        if (next !== undefined && next !== selected) onSelect(next);
      }}
    >
      {options.map((option, index) => (
        <ToggleButton key={option} id={String(option)}>
          {index > 0 ? <ToggleButtonGroup.Separator /> : null}
          {labelOf(option)}
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  );
}
