export const MCP_DEFAULT_INSTANCE_SLUG = "default";
export const MCP_INSTANCE_SLUG_MAX = 40;
export const MCP_RESERVED_INSTANCE_SLUGS: readonly string[] = [MCP_DEFAULT_INSTANCE_SLUG, "sse", "messages"];

const FALLBACK_SLUG = "instance";
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

export function instanceSlugValid(slug: string): boolean {
  return slug.length <= MCP_INSTANCE_SLUG_MAX && SLUG_PATTERN.test(slug) && !MCP_RESERVED_INSTANCE_SLUGS.includes(slug);
}

function trimmed(value: string, max: number): string {
  return value.slice(0, max).replace(/-+$/, "");
}

export function instanceSlugFrom(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/ß/g, "ss")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "");
  const cut = trimmed(slug, MCP_INSTANCE_SLUG_MAX);
  return cut && !MCP_RESERVED_INSTANCE_SLUGS.includes(cut) ? cut : FALLBACK_SLUG;
}

export function uniqueInstanceSlug(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const start = instanceSlugValid(base) ? base : instanceSlugFrom(base);
  if (!used.has(start)) return start;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${trimmed(start, MCP_INSTANCE_SLUG_MAX - suffix.length)}${suffix}`;
    if (!used.has(candidate) && instanceSlugValid(candidate)) return candidate;
  }
}
