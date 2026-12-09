import { checkServerUrl } from "@/lib/mcp/url-guard";

function trimmed(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

export function upstreamBaseUrl(value: string): string {
  const text = value.trim();
  if (!text) return "";
  const url = URL.canParse(text) ? new URL(text) : null;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) throw new Error("INVALID_URL");
  if (!checkServerUrl(url.origin, true).ok) throw new Error("UPSTREAM_URL_BLOCKED");
  return url.toString().replace(/\/$/, "");
}

export function sameBaseUrl(left: string, right: string): boolean {
  return trimmed(left) === trimmed(right);
}
