"use client";

import { useMemo } from "react";
import SearchSelect from "@/components/console/search-select";
import type { KnowledgeFolderView } from "@/types/knowledge";

const ROOT = ":root";

function withinFolder(folder: KnowledgeFolderView, byId: Map<string, KnowledgeFolderView>, rootId: string): boolean {
  const seen = new Set<string>();
  let current: KnowledgeFolderView | undefined = folder;
  while (current && !seen.has(current.id)) {
    if (current.id === rootId) return true;
    seen.add(current.id);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return false;
}

function folderPath(folder: KnowledgeFolderView, byId: Map<string, KnowledgeFolderView>): string {
  const names: string[] = [];
  const seen = new Set<string>();
  let current: KnowledgeFolderView | undefined = folder;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    names.unshift(current.name);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return names.join(" / ");
}

export default function FolderPicker({
  label,
  rootLabel,
  folders,
  value,
  onChange,
  excludeId,
  isDisabled,
}: {
  label: string;
  rootLabel: string;
  folders: KnowledgeFolderView[];
  value: string | null;
  onChange: (folderId: string | null) => void;
  excludeId?: string;
  isDisabled?: boolean;
}) {
  const items = useMemo(() => {
    const byId = new Map(folders.map((folder) => [folder.id, folder]));
    const paths = folders
      .filter((folder) => !excludeId || !withinFolder(folder, byId, excludeId))
      .map((folder) => ({ id: folder.id, label: folderPath(folder, byId) }))
      .sort((a, b) => a.label.localeCompare(b.label));
    return [{ id: ROOT, label: rootLabel }, ...paths];
  }, [folders, excludeId, rootLabel]);

  return (
    <SearchSelect
      label={label}
      items={items}
      value={value ?? ROOT}
      onChange={(id) => onChange(id === ROOT ? null : id)}
      isDisabled={isDisabled}
    />
  );
}
