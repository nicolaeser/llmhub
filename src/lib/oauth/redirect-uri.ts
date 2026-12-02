import { MAX_URI_LENGTH } from "@/lib/oauth/constants";

const BLOCKED_SCHEMES = new Set([
  "javascript",
  "data",
  "vbscript",
  "file",
  "blob",
  "about",
  "filesystem",
  "view-source",
  "ws",
  "wss",
  "ftp",
  "mailto",
  "tel",
  "sms",
  "chrome",
  "chrome-extension",
  "intent",
]);

const PRIVATE_SCHEME = /^[a-z][a-z0-9+.-]*$/;

export type RedirectKind = "https" | "loopback" | "app";

function hasControlOrSpace(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  return bare === "localhost" || bare === "::1" || /^127(?:\.\d{1,3}){3}$/.test(bare);
}

export function redirectKind(raw: string): RedirectKind | null {
  if (!raw || raw.length > MAX_URI_LENGTH || hasControlOrSpace(raw) || raw.includes("#")) return null;
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.username || url.password) return null;
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (scheme === "https") return url.hostname ? "https" : null;
  if (scheme === "http") return url.hostname && isLoopbackHost(hostOf(url)) ? "loopback" : null;
  if (!PRIVATE_SCHEME.test(scheme) || BLOCKED_SCHEMES.has(scheme)) return null;
  return "app";
}

function loopbackKey(raw: string): string | null {
  if (redirectKind(raw) !== "loopback") return null;
  const url = new URL(raw);
  return `${hostOf(url)}|${url.pathname}|${url.search}`;
}

export function redirectUriMatches(registered: readonly string[], requested: string): boolean {
  if (!redirectKind(requested)) return false;
  if (registered.includes(requested)) return true;
  const key = loopbackKey(requested);
  return key !== null && registered.some((uri) => loopbackKey(uri) === key);
}

export function chooseRedirectUri(registered: readonly string[], requested: string): string | null {
  if (!requested) return registered.length === 1 && redirectKind(registered[0]!) ? registered[0]! : null;
  return redirectUriMatches(registered, requested) ? requested : null;
}

export function redirectDisplay(raw: string): { host: string; scheme: string; loopback: boolean } {
  const url = new URL(raw);
  const kind = redirectKind(raw);
  return {
    host: kind === "app" ? url.host || url.pathname.split("/")[0] || "" : url.host,
    scheme: url.protocol.slice(0, -1).toLowerCase(),
    loopback: kind === "loopback",
  };
}

export function withQuery(base: string, params: Record<string, string>): string {
  const url = new URL(base);
  for (const [name, value] of Object.entries(params)) {
    if (value) url.searchParams.set(name, value);
  }
  return url.toString();
}
