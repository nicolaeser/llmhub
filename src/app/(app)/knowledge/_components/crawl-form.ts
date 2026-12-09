import { patternVerdict, urlFilter } from "@/lib/rag/crawl/patterns";
import { inHostScope, normalizeUrl, withScheme } from "@/lib/rag/crawl/urls";
import { CRAWL_MODES, DEFAULT_CRAWL_DEPTH, DEFAULT_CRAWL_URLS, MAX_CRAWL_DEPTH, MAX_CRAWL_URLS } from "@/schemas/knowledge-crawl";
import type { KnowledgeSourceView, SourceSchedule } from "@/types/knowledge";
import type { CrawlConfig, CrawlMode, CrawlPattern, CrawlPatternType, CrawlPatternVerdict } from "@/types/knowledge-crawl";

export type RefreshSchedule = Exclude<SourceSchedule, "manual">;

export type PatternRow = { key: string; type: CrawlPatternType; value: string };

export type CrawlDraft = {
  mode: CrawlMode;
  url: string;
  maxUrls: number;
  maxDepth: number;
  include: PatternRow[];
  exclude: PatternRow[];
  respectRobots: boolean;
  includeSubdomains: boolean;
  name: string;
  folderId: string | null;
  autoRefresh: boolean;
  schedule: RefreshSchedule;
  autoRemove: boolean;
  autoDiscover: boolean;
};

export type TestVerdict = "included" | "excluded" | "not_included" | "out_of_scope" | "invalid";

let rowCounter = 0;

export function patternRow(pattern: CrawlPattern = { type: "glob", value: "" }): PatternRow {
  rowCounter += 1;
  return { key: `row-${rowCounter}`, type: pattern.type, value: pattern.value };
}

function patternsOf(raw: unknown): PatternRow[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const entry = item as Partial<CrawlPattern> | null;
    if (!entry || (entry.type !== "glob" && entry.type !== "regex") || typeof entry.value !== "string") return [];
    return [patternRow({ type: entry.type, value: entry.value })];
  });
}

function numberIn(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

export function initialDraft(source: KnowledgeSourceView | null, folderId: string | null): CrawlDraft {
  const config = source?.config ?? {};
  const mode = CRAWL_MODES.find((item) => item === config.mode) ?? "single";
  return {
    mode,
    url: typeof config.url === "string" ? config.url : "",
    maxUrls: numberIn(config.maxUrls, 1, MAX_CRAWL_URLS, DEFAULT_CRAWL_URLS),
    maxDepth: numberIn(config.maxDepth, 0, MAX_CRAWL_DEPTH, DEFAULT_CRAWL_DEPTH),
    include: patternsOf(config.include),
    exclude: patternsOf(config.exclude),
    respectRobots: config.respectRobots !== false,
    includeSubdomains: config.includeSubdomains === true,
    name: source?.name ?? "",
    folderId: source ? source.folderId : folderId,
    autoRefresh: source ? source.schedule !== "manual" : true,
    schedule: source && source.schedule !== "manual" ? source.schedule : "weekly",
    autoRemove: source?.autoRemove ?? true,
    autoDiscover: source?.autoDiscover ?? true,
  };
}

export function draftUrl(draft: Pick<CrawlDraft, "url">): string | null {
  return draft.url.trim() ? normalizeUrl(withScheme(draft.url)) : null;
}

export function rowVerdict(row: PatternRow): CrawlPatternVerdict {
  return patternVerdict({ type: row.type, value: row.value });
}

function validPatterns(rows: PatternRow[]): CrawlPattern[] {
  return rows.filter((row) => rowVerdict(row).ok).map((row) => ({ type: row.type, value: row.value.trim() }));
}

export function patternsValid(draft: CrawlDraft): boolean {
  return [...draft.include, ...draft.exclude].every((row) => rowVerdict(row).ok);
}

export function draftConfig(draft: CrawlDraft): CrawlConfig | null {
  const url = draftUrl(draft);
  if (!url) return null;
  const withPatterns = draft.mode !== "single";
  return {
    mode: draft.mode,
    url,
    maxUrls: draft.maxUrls,
    maxDepth: draft.maxDepth,
    include: withPatterns ? validPatterns(draft.include) : [],
    exclude: withPatterns ? validPatterns(draft.exclude) : [],
    respectRobots: draft.respectRobots,
    includeSubdomains: draft.includeSubdomains,
  };
}

export function testUrl(draft: CrawlDraft, raw: string): TestVerdict {
  const url = raw.trim() ? normalizeUrl(withScheme(raw)) : null;
  if (!url) return "invalid";
  const start = draftUrl(draft);
  if (start && !inHostScope(start, url, draft.includeSubdomains)) return "out_of_scope";
  const verdict = urlFilter(validPatterns(draft.include), validPatterns(draft.exclude))(url);
  return verdict === "invalid" ? "invalid" : verdict;
}

export function previewKey(draft: CrawlDraft): string {
  const config = draftConfig(draft);
  return config ? JSON.stringify(config) : "";
}

export function targetKey(draft: CrawlDraft): string {
  return `${draft.mode} ${draftUrl(draft) ?? ""}`;
}
