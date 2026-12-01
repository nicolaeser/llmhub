import type { SourceSchedule } from "@/types/knowledge";

export type CrawlMode = "single" | "sitemap" | "site";

export type CrawlPatternType = "glob" | "regex";

export type CrawlPattern = { type: CrawlPatternType; value: string };

export type CrawlConfig = {
  mode: CrawlMode;
  url: string;
  maxUrls: number;
  maxDepth: number;
  include: CrawlPattern[];
  exclude: CrawlPattern[];
  respectRobots: boolean;
  includeSubdomains: boolean;
};

export type CrawlPatternError = "empty" | "too_long" | "syntax" | "unsupported" | "too_complex";

export type CrawlPatternVerdict = { ok: true } | { ok: false; error: CrawlPatternError };

export type CrawlUrlVerdict = "included" | "excluded" | "not_included" | "invalid";

export type CrawlUrlCode = "CRAWL_URL_INVALID" | "CRAWL_URL_BLOCKED";

export type RobotsRule = { allow: boolean; pattern: string };

export type RobotsPolicy = {
  rules: RobotsRule[];
  crawlDelayMs: number | null;
  sitemaps: string[];
};

export type RobotsState = "found" | "missing" | "unreachable" | "ignored";

export type CrawlHostRobots = { state: RobotsState; policy: RobotsPolicy };

export type SitemapEntries = { kind: "urls" | "index"; urls: string[] };

export type CrawlFetched = {
  url: string;
  status: number;
  headers: Headers;
  bytes: Uint8Array;
  redirected: boolean;
};

export type CrawlRequest = {
  url: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  maxBytes: number;
};

export type CrawlTransport = (request: CrawlRequest) => Promise<CrawlFetched>;

export type CrawlDeps = {
  transport: CrawlTransport;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  minIntervalMs: number;
};

export type CrawlPage = {
  title: string;
  markdown: string;
  links: string[];
  canonical: string | null;
  noindex: boolean;
  nofollow: boolean;
  loginWall: boolean;
  soft404: boolean;
};

export type CrawlContentKind = "html" | "text" | "document" | "unsupported";

export type CrawlPreviewInput = {
  storeId: string;
  mode: CrawlMode;
  url: string;
  maxUrls: number;
  include: CrawlPattern[];
  exclude: CrawlPattern[];
  respectRobots: boolean;
  includeSubdomains: boolean;
};

export type CrawlPreview = {
  url: string;
  host: string;
  title: string;
  robots: RobotsState;
  startAllowed: boolean;
  sitemapUrl: string | null;
  contentKind: CrawlContentKind | null;
  status: number | null;
  loginWall: boolean;
  noindex: boolean;
  matchedCount: number;
  excludedCount: number;
  matched: string[];
  excluded: string[];
  estimatedPages: number | null;
  truncated: boolean;
};

export type CrawlSourceInput = {
  storeId: string;
  folderId: string | null;
  name: string;
  config: CrawlConfig;
  schedule: SourceSchedule;
  autoRemove: boolean;
  autoDiscover: boolean;
};
