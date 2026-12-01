import { extensionOf } from "@/lib/rag/extract";
import { SyncError } from "@/lib/rag/sync/http";

const DOCUMENT_TYPES: Record<string, string> = {
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  mdx: "text/markdown",
  rst: "text/plain",
  adoc: "text/plain",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  yaml: "text/yaml",
  yml: "text/yaml",
  xml: "application/xml",
  html: "text/html",
  htm: "text/html",
  xhtml: "application/xhtml+xml",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pdf: "application/pdf",
  epub: "application/epub+zip",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  tif: "image/tiff",
  tiff: "image/tiff",
  bmp: "image/bmp",
};

const MAX_SEGMENT_STATES = 4096;

export const SYNC_EXTENSIONS: readonly string[] = Object.keys(DOCUMENT_TYPES);

export function syncableName(name: string): boolean {
  return Object.hasOwn(DOCUMENT_TYPES, extensionOf(name));
}

export function contentTypeFor(name: string, fallback = "application/octet-stream"): string {
  return DOCUMENT_TYPES[extensionOf(name)] ?? fallback;
}

export function withExtension(name: string, extension: string): string {
  const clean = sanitizeName(name) || "document";
  return clean.toLowerCase().endsWith(`.${extension}`) ? clean : `${clean}.${extension}`;
}

export function sanitizeName(name: string): string {
  return Array.from(name, (char) => (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 || char === "/" || char === "\\" ? " " : char))
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

function segmentMatches(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      p += 1;
      t += 1;
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p;
      mark = t;
      p += 1;
    } else if (star !== -1) {
      p = star + 1;
      mark += 1;
      t = mark;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p += 1;
  return p === pattern.length;
}

export function globMatches(glob: string, path: string): boolean {
  const pattern = glob.trim().replace(/^\/+/, "").split("/").filter(Boolean);
  const parts = path.replace(/^\/+/, "").split("/").filter(Boolean);
  if (!pattern.length) return false;
  const anchored = glob.includes("/") ? pattern : ["**", ...pattern];
  if (anchored.length * (parts.length + 1) > MAX_SEGMENT_STATES) return false;
  const memo = new Map<number, boolean>();
  const visit = (pi: number, ti: number): boolean => {
    const key = pi * (parts.length + 1) + ti;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result: boolean;
    if (pi === anchored.length) result = ti === parts.length;
    else if (anchored[pi] === "**") result = visit(pi + 1, ti) || (ti < parts.length && visit(pi, ti + 1));
    else result = ti < parts.length && segmentMatches(anchored[pi]!.toLowerCase(), parts[ti]!.toLowerCase()) && visit(pi + 1, ti + 1);
    memo.set(key, result);
    return result;
  };
  return visit(0, 0);
}

export function pathSelected(path: string, include: readonly string[], exclude: readonly string[]): boolean {
  if (include.length && !include.some((glob) => globMatches(glob, path))) return false;
  return !exclude.some((glob) => globMatches(glob, path));
}

export function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function numberOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return null;
}

export function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function listOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(recordOf) : [];
}

export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function trimSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, "");
}

export function relativeTo(prefix: string, path: string): string {
  const base = trimSlashes(prefix);
  const full = trimSlashes(path);
  if (!base) return full;
  return full === base ? "" : full.startsWith(`${base}/`) ? full.slice(base.length + 1) : full;
}

export function percentDecode(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => new TextDecoder().decode(Buffer.from(run.replace(/%/g, ""), "hex")));
}

export function pathSegments(path: string): string[] {
  return path.split("/").filter((segment) => segment !== "" && segment !== "." && segment !== "..");
}

export function urlSegment(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") throw new SyncError("SYNC_NOT_FOUND");
  return encodeURIComponent(trimmed);
}
