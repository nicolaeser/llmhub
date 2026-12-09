export const EMBED_MAX_ORIGINS = 20;
export const EMBED_ORIGIN_MAX_LENGTH = 253;

const WILDCARD_PREFIX = "*.";
const HOST_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

function hostLabels(host: string): string[] | null {
  const labels = host.split(".");
  return labels.every((label) => HOST_LABEL.test(label)) ? labels : null;
}

function validHost(hostname: string, wildcard: boolean): boolean {
  if (!hostname || hostname.startsWith("[")) return false;
  const labels = hostLabels(hostname);
  if (!labels) return false;
  return !wildcard || labels.length >= 2;
}

export function normalizeOrigin(input: string): string | null {
  const raw = input.trim();
  if (!raw || raw.length > EMBED_ORIGIN_MAX_LENGTH) return null;
  const match = /^(https?):\/\/(\*\.)?([^/?#]+?)\/?$/i.exec(raw);
  if (!match) return null;
  const wildcard = Boolean(match[2]);
  let parsed: URL;
  try {
    parsed = new URL(`${match[1]}://${match[3]}`);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
  if (!validHost(parsed.hostname, wildcard)) return null;
  return `${parsed.protocol}//${wildcard ? WILDCARD_PREFIX : ""}${parsed.host}`;
}

export function normalizeOrigins(inputs: readonly string[]): { origins: string[]; invalid: string[] } {
  const origins: string[] = [];
  const invalid: string[] = [];
  for (const input of inputs) {
    if (!input.trim()) continue;
    const origin = normalizeOrigin(input);
    if (!origin) invalid.push(input.trim());
    else if (!origins.includes(origin)) origins.push(origin);
  }
  return { origins, invalid };
}

export function frameAncestors(origins: readonly string[]): string {
  const valid = origins.flatMap((origin) => {
    const normalized = normalizeOrigin(origin);
    return normalized ? [normalized] : [];
  });
  return valid.length ? [...new Set(valid)].join(" ") : "'none'";
}
