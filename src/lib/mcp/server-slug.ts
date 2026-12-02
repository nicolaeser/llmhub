export const MAX_SERVER_SLUG_LENGTH = 32;
export const SERVER_SLUG_FALLBACK = "server";

function byCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function serverSlug(name: string): string {
  const cleaned = name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, MAX_SERVER_SLUG_LENGTH)
    .replace(/[_-]+$/, "");
  return cleaned || SERVER_SLUG_FALLBACK;
}

export function uniqueSlugs<T extends { id: string; name: string }>(items: T[], reserved: Iterable<string> = []): Map<string, string> {
  const taken = new Set(reserved);
  const slugs = new Map<string, string>();
  const ordered = [...items].sort((a, b) => byCodeUnits(a.name, b.name) || byCodeUnits(a.id, b.id));
  for (const item of ordered) {
    const base = serverSlug(item.name);
    let slug = base;
    for (let n = 2; taken.has(slug); n += 1) {
      const suffix = `-${n}`;
      slug = `${base.slice(0, MAX_SERVER_SLUG_LENGTH - suffix.length)}${suffix}`;
    }
    taken.add(slug);
    slugs.set(item.id, slug);
  }
  return slugs;
}

const KB_SERVER_PREFIX = "kb-";

export const KB_ENTRY_NAME = "knowledge";

export const SYSTEM_ENTRY_NAME = "llmhub-system";

export function kbServerName(name: string): string {
  return serverSlug(`${KB_SERVER_PREFIX}${name.trim() || KB_ENTRY_NAME}`);
}
