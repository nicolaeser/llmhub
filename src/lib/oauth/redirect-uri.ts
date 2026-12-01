export const MAX_REDIRECT_URI_LENGTH = 2048;

const BLOCKED_SCHEMES = new Set([
  "javascript",
  "data",
  "vbscript",
  "file",
  "blob",
  "about",
  "filesystem",
  "ws",
  "wss",
  "ftp",
  "mailto",
  "tel",
  "sms",
  "intent",
  "chrome",
  "chrome-extension",
  "view-source",
]);
const SCHEME = /^[a-z][a-z0-9+.-]*$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isControl(char: string): boolean {
  const code = char.charCodeAt(0);
  return code < 32 || code === 127;
}

export type RedirectKind = "https" | "loopback" | "private";

function parsed(uri: string): URL | null {
  if (!uri || uri.length > MAX_REDIRECT_URI_LENGTH || /\s/.test(uri) || [...uri].some(isControl)) return null;
  if (!URL.canParse(uri)) return null;
  return new URL(uri);
}

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function redirectKind(uri: string): RedirectKind | null {
  const url = parsed(uri);
  if (!url || url.hash || uri.includes("#")) return null;
  if (url.username || url.password) return null;
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (scheme === "https") return url.hostname ? "https" : null;
  if (scheme === "http") return isLoopbackHost(url.hostname) ? "loopback" : null;
  if (!SCHEME.test(scheme) || BLOCKED_SCHEMES.has(scheme)) return null;
  return "private";
}

export function validRedirectUri(uri: string): boolean {
  return redirectKind(uri) !== null;
}

function withoutPort(url: URL): string {
  const copy = new URL(url.toString());
  copy.port = "";
  return copy.toString();
}

export function redirectMatches(registered: readonly string[], requested: string): boolean {
  const kind = redirectKind(requested);
  if (!kind) return false;
  if (registered.includes(requested)) return true;
  if (kind !== "loopback") return false;
  const asked = new URL(requested);
  return registered.some((candidate) => {
    if (redirectKind(candidate) !== "loopback") return false;
    const known = new URL(candidate);
    return known.hostname === asked.hostname && withoutPort(known) === withoutPort(asked);
  });
}

export function redirectHost(uri: string): string {
  const kind = redirectKind(uri);
  if (!kind) return "";
  const url = new URL(uri);
  if (kind === "private") return `${url.protocol}//${url.host}`.replace(/\/\/$/, "");
  return url.hostname.toLowerCase();
}

export function withParams(uri: string, params: Record<string, string>): string {
  const url = new URL(uri);
  for (const [name, value] of Object.entries(params)) if (value !== "") url.searchParams.set(name, value);
  return url.toString();
}
