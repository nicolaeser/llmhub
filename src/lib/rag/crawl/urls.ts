import { MAX_MATCH_URL_LENGTH } from "@/lib/rag/crawl/patterns";

const TRACKING_PARAMS = new Set([
  "gclid",
  "dclid",
  "gbraid",
  "wbraid",
  "fbclid",
  "msclkid",
  "yclid",
  "twclid",
  "ttclid",
  "li_fat_id",
  "igshid",
  "mc_cid",
  "mc_eid",
  "_ga",
  "_gl",
  "_hsenc",
  "_hsmi",
  "__hssc",
  "__hstc",
  "__hsfp",
  "hsctatracking",
  "mkt_tok",
  "oly_anon_id",
  "oly_enc_id",
  "vero_conv",
  "vero_id",
  "wickedid",
  "ref_src",
  "ref_url",
  "s_cid",
  "spm",
]);
const TRACKING_PREFIXES = ["utm_", "pk_", "mtm_", "matomo_"];
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const MAX_FILENAME = 120;

function trackingParam(name: string): boolean {
  const lower = name.toLowerCase();
  return TRACKING_PARAMS.has(lower) || TRACKING_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function decodedName(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return raw;
  }
}

export function withScheme(raw: string): string {
  const value = raw.trim();
  return SCHEME.test(value) || !value ? value : `https://${value}`;
}

export function normalizeUrl(raw: string, base?: string | URL): string | null {
  const value = raw.trim();
  if (!value || value.length > MAX_MATCH_URL_LENGTH * 2 || !URL.canParse(value, base)) return null;
  const url = new URL(value, base);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password || !url.hostname) return null;
  url.hash = "";
  url.hostname = url.hostname.replace(/\.$/, "");
  if (url.search) {
    const kept = url.search
      .slice(1)
      .split("&")
      .filter((part) => part && !trackingParam(decodedName(part.split("=")[0] ?? "")));
    url.search = kept.length ? `?${kept.join("&")}` : "";
  }
  const href = url.href;
  return href.length <= MAX_MATCH_URL_LENGTH ? href : null;
}

function siteHost(host: string): string {
  const lower = host.toLowerCase();
  return lower.startsWith("www.") ? lower.slice(4) : lower;
}

export function inHostScope(start: string, target: string, includeSubdomains: boolean): boolean {
  if (!URL.canParse(start) || !URL.canParse(target)) return false;
  const from = new URL(start);
  const to = new URL(target);
  if (to.protocol !== "http:" && to.protocol !== "https:") return false;
  if (from.port !== to.port) return false;
  const base = siteHost(from.hostname);
  const host = to.hostname.toLowerCase();
  if (siteHost(host) === base) return true;
  return includeSubdomains && host.endsWith(`.${base}`);
}

export function hostKey(url: string): string {
  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.host}`;
}

function decodedSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function documentFilename(url: string, extension: string): string {
  const parsed = new URL(url);
  const segments = parsed.pathname.split("/").filter(Boolean);
  const last = segments.at(-1) ?? "";
  const stem = decodedSegment(last)
    .replace(/\.[A-Za-z0-9]{1,8}$/, "")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  const base = stem || parsed.hostname.replace(/^www\./, "");
  return `${base.slice(0, MAX_FILENAME - extension.length - 1)}.${extension}`;
}

export function urlExtension(url: string): string {
  const path = new URL(url).pathname;
  const last = path.slice(path.lastIndexOf("/") + 1);
  const dot = last.lastIndexOf(".");
  return dot > 0 ? last.slice(dot + 1).toLowerCase() : "";
}
