import type { KnowledgeDocumentView, KnowledgeFolderView } from "@/types/knowledge";

export const ALL = ":all";

export type DocumentFilters = { query: string; type: string; creator: string };

export function extensionOf(filename: string): string {
  const base = filename.toLowerCase().split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1) : "";
}

export function documentType(document: Pick<KnowledgeDocumentView, "origin" | "filename">): string {
  return extensionOf(document.filename) || document.origin;
}

export function typeOptions(documents: Pick<KnowledgeDocumentView, "origin" | "filename">[]): {
  origins: KnowledgeDocumentView["origin"][];
  extensions: string[];
} {
  const origins = new Set<KnowledgeDocumentView["origin"]>();
  const extensions = new Set<string>();
  for (const document of documents) {
    origins.add(document.origin);
    const extension = extensionOf(document.filename);
    if (extension) extensions.add(extension);
  }
  return { origins: [...origins].sort(), extensions: [...extensions].sort() };
}

export function filtersActive(filters: DocumentFilters): boolean {
  return Boolean(filters.query.trim()) || filters.type !== ALL || filters.creator !== ALL;
}

export function matchesFilters(document: KnowledgeDocumentView, filters: DocumentFilters): boolean {
  const query = filters.query.trim().toLowerCase();
  if (query) {
    const haystack = `${document.title}\n${document.filename}\n${document.externalId}`.toLowerCase();
    if (!haystack.includes(query)) return false;
  }
  if (filters.type !== ALL) {
    const [kind, value] = filters.type.split(":");
    if (kind === "origin" && document.origin !== value) return false;
    if (kind === "ext" && extensionOf(document.filename) !== value) return false;
  }
  if (filters.creator !== ALL && document.createdBy !== filters.creator) return false;
  return true;
}

export function childFolders(folders: KnowledgeFolderView[], parentId: string | null): KnowledgeFolderView[] {
  return folders.filter((folder) => folder.parentId === parentId).sort((a, b) => a.name.localeCompare(b.name));
}

export function folderTrail(folders: KnowledgeFolderView[], folderId: string | null): KnowledgeFolderView[] {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const trail: KnowledgeFolderView[] = [];
  const seen = new Set<string>();
  let current = folderId ? byId.get(folderId) : undefined;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    trail.unshift(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return trail;
}

export function folderPathLabel(folders: KnowledgeFolderView[], folderId: string | null): string {
  return folderTrail(folders, folderId)
    .map((folder) => folder.name)
    .join(" / ");
}

export function subtreeFolderIds(folders: KnowledgeFolderView[], rootId: string): Set<string> {
  const ids = new Set<string>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const folder of folders) {
      if (folder.parentId && ids.has(folder.parentId) && !ids.has(folder.id)) {
        ids.add(folder.id);
        grew = true;
      }
    }
  }
  return ids;
}

export function folderDocumentCount(
  folders: KnowledgeFolderView[],
  documents: Pick<KnowledgeDocumentView, "folderId">[],
  rootId: string,
): number {
  const ids = subtreeFolderIds(folders, rootId);
  return documents.filter((document) => document.folderId && ids.has(document.folderId)).length;
}
