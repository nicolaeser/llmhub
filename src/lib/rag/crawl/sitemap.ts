import { gunzipSync } from "node:zlib";
import { decodeEntities } from "@/lib/mcp/docs-source";
import type { SitemapEntries } from "@/types/knowledge-crawl";

export const MAX_SITEMAP_BYTES = 25_000_000;
export const MAX_SITEMAP_ENTRIES = 50_000;
export const MAX_SITEMAP_DEPTH = 3;
export const MAX_SITEMAP_FILES = 50;

const LOC = /<(?:[A-Za-z0-9_-]+:)?loc\b[^>]*>([\s\S]{0,4000}?)<\/(?:[A-Za-z0-9_-]+:)?loc\s*>/gi;
const ROOT = /<(?:[A-Za-z0-9_-]+:)?(urlset|sitemapindex)\b/i;
const CDATA = /^<!\[CDATA\[([\s\S]*)\]\]>$/;

export function isGzip(bytes: Uint8Array): boolean {
  return bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export function gunzipped(bytes: Uint8Array, maxBytes = MAX_SITEMAP_BYTES): Uint8Array {
  try {
    return gunzipSync(bytes, { maxOutputLength: maxBytes });
  } catch {
    throw new Error("CRAWL_SITEMAP_INVALID");
  }
}

function locValue(raw: string): string {
  const trimmed = raw.trim();
  const cdata = CDATA.exec(trimmed);
  return (cdata ? cdata[1]! : decodeEntities(trimmed)).trim();
}

export function parseSitemap(bytes: Uint8Array): SitemapEntries | null {
  const content = isGzip(bytes) ? gunzipped(bytes) : bytes;
  const text = Buffer.from(content.subarray(0, MAX_SITEMAP_BYTES))
    .toString("utf8")
    .replace(/^\uFEFF/, "");
  const root = ROOT.exec(text.slice(0, 4096));
  if (root) {
    const urls: string[] = [];
    for (const match of text.matchAll(LOC)) {
      const value = locValue(match[1]!);
      if (value) urls.push(value);
      if (urls.length >= MAX_SITEMAP_ENTRIES) break;
    }
    return { kind: root[1]!.toLowerCase() === "sitemapindex" ? "index" : "urls", urls };
  }
  if (/^\s*</.test(text)) return null;
  const lines = text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length || !lines.every((line) => /^https?:\/\/\S+$/i.test(line))) return null;
  return { kind: "urls", urls: lines.slice(0, MAX_SITEMAP_ENTRIES) };
}
