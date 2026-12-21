"use client";

import { useEffect, useRef } from "react";
import { Tabs } from "@heroui/react";
import { useTabParam } from "@/lib/hooks/use-search-param";
import type { PageTab } from "@/types/console";

export function scrollSelectedTabIntoView(root: ParentNode | null): boolean {
  const active = root?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
  if (typeof active?.scrollIntoView !== "function") return false;
  active.scrollIntoView({ block: "nearest", inline: "nearest" });
  return true;
}

export default function PageTabs({ label, tabs }: { label: string; tabs: readonly PageTab[] }) {
  const [selected, select] = useTabParam(tabs.map((tab) => tab.id));
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!selected || tabs.length < 2) return;
    scrollSelectedTabIntoView(rootRef.current);
  }, [selected, tabs.length]);

  if (tabs.length < 2) return tabs[0]?.panel ?? null;
  if (!selected) return null;
  return (
    <Tabs
      ref={rootRef}
      className="min-w-0 max-w-full"
      variant="secondary"
      selectedKey={selected}
      onSelectionChange={(key) => select(String(key))}
    >
      <Tabs.ListContainer className="min-w-0 max-w-full">
        <Tabs.List aria-label={label}>
          {tabs.map((tab) => (
            <Tabs.Tab key={tab.id} id={tab.id} className="w-auto whitespace-nowrap">
              {tab.label}
              <Tabs.Indicator />
            </Tabs.Tab>
          ))}
        </Tabs.List>
      </Tabs.ListContainer>
      {tabs.map((tab) => (
        <Tabs.Panel key={tab.id} id={tab.id} className="px-0 pt-2 pb-0">
          {tab.panel}
        </Tabs.Panel>
      ))}
    </Tabs>
  );
}
