import type { McpDocsAuthType, McpDocsLink, McpFetch } from "@/types/mcp";

export type McpDocsCrawlStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export type McpDocsPageStatus = "queued" | "indexed" | "skipped" | "failed";

export type McpDocsPageKind = "page" | "spec" | "file";

export type McpDocsVia =
  | "start"
  | "link"
  | "nav"
  | "next"
  | "sitemap"
  | "llms"
  | "search_index"
  | "spec_probe"
  | "spec_link"
  | "script"
  | "canonical"
  | "embedded"
  | "manual";

export type McpDocsReason =
  | ""
  | "embedded_data"
  | "converted_spec"
  | "robots"
  | "out_of_scope"
  | "other_site"
  | "session_url"
  | "asset"
  | "duplicate"
  | "duplicate_canonical"
  | "duplicate_redirect"
  | "redirect_out_of_scope"
  | "login_wall"
  | "js_only"
  | "empty"
  | "not_text"
  | "needs_ocr"
  | "extract_failed"
  | "too_large"
  | "script_without_docs"
  | "index_file"
  | "page_limit"
  | "byte_limit"
  | "time_limit"
  | "depth_limit"
  | "cancelled"
  | "auth_required"
  | "not_found"
  | "rate_limited"
  | "server_error"
  | "timeout"
  | "network"
  | "blocked_address"
  | "http_error";

export type McpDocsLimit = "pages" | "bytes" | "time" | "depth";

export type McpDocsCrawlLimits = {
  pages: number;
  bytes: number;
  timeMs: number;
  depth: number;
};

export type McpDocsScope = "prefix" | "site";

export type McpDocsManualPage = {
  name: string;
  kind: "page" | "file";
  text: string;
};

export type McpDocsCrawlInput = {
  links: McpDocsLink[];
  pages?: McpDocsManualPage[];
  serverId?: string | null;
  limits?: Partial<McpDocsCrawlLimits>;
  respectRobots?: boolean;
  scope?: McpDocsScope;
};

export type McpDocsStoredLink = {
  url: string;
  internal: boolean;
  crawl: boolean;
  auth: McpDocsAuthType;
  name: string;
  secret: string;
};

export type McpDocsCrawlConfig = {
  links: McpDocsStoredLink[];
  limits: McpDocsCrawlLimits;
  respectRobots: boolean;
  scope: McpDocsScope;
};

export type McpDocsDiscoveryEvent = {
  url: string;
  source: "robots" | "sitemap" | "llms" | "spec_probe" | "search_index" | "script";
  outcome: "found" | "none" | "failed" | "blocked";
  urls: number;
};

export type McpDocsCrawlStats = {
  found: number;
  queued: number;
  indexed: number;
  skipped: number;
  failed: number;
  specs: number;
  bytes: number;
  fetches: number;
  elapsedMs: number;
  outOfScope: number;
  unrecorded: number;
  jsOnly: number;
  loginWalls: number;
  reasons: Partial<Record<McpDocsReason, number>>;
  truncated: McpDocsLimit | null;
  discovered: boolean;
  discovery: McpDocsDiscoveryEvent[];
};

export type McpDocsCrawlView = {
  id: string;
  status: McpDocsCrawlStatus;
  serverId: string | null;
  links: { url: string; auth: McpDocsAuthType; crawl: boolean; internal: boolean }[];
  limits: McpDocsCrawlLimits;
  respectRobots: boolean;
  scope: McpDocsScope;
  stats: McpDocsCrawlStats;
  error: string;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  purgedAt: string | null;
};

export type McpDocsPageView = {
  id: string;
  url: string;
  title: string;
  status: McpDocsPageStatus;
  reason: McpDocsReason;
  kind: McpDocsPageKind;
  bytes: number;
  depth: number;
  attempts: number;
  fetchedAt: string | null;
};

export type McpDocsPageFilter = {
  status?: McpDocsPageStatus | McpDocsPageStatus[];
  kind?: McpDocsPageKind;
  reason?: McpDocsReason;
  query?: string;
  cursor?: string;
  limit?: number;
};

export type McpDocsPageList = {
  pages: McpDocsPageView[];
  next: string | null;
};

export type McpDocsSection = {
  anchor: string;
  title: string;
  level: number;
  trail: string[];
  start: number;
  end: number;
};

export type McpDocsParamLocation = "path" | "query" | "header" | "body" | "";

export type McpDocsParamHint = {
  name: string;
  type: string;
  required: boolean | null;
  location: McpDocsParamLocation;
  description: string;
};

export type McpDocsHintSource = "heading" | "text" | "code" | "curl" | "http";

export type McpDocsEndpointHint = {
  method: string;
  path: string;
  host: string;
  pageUrl: string;
  anchor: string;
  section: string;
  source: McpDocsHintSource;
  params: McpDocsParamHint[];
};

export type McpDocsPageText = McpDocsPageView & {
  text: string;
  sections: McpDocsSection[];
  hints: McpDocsEndpointHint[];
};

export type McpDocsSpecText = {
  url: string;
  title: string;
  text: string;
};

export type McpDocsQueued = {
  url: string;
  depth: number;
  via: McpDocsVia;
  kind: McpDocsPageKind;
  role: "page" | "spec" | "script" | "file";
  site: number;
};

export type McpDocsRecord = {
  url: string;
  title: string;
  status: Exclude<McpDocsPageStatus, "queued">;
  reason: McpDocsReason;
  kind: McpDocsPageKind;
  text: string;
  bytes: number;
  contentHash: string;
  depth: number;
  attempts: number;
  fetchedAt: Date | null;
};

export type McpDocsResume = {
  known: Map<string, McpDocsPageStatus>;
  queued: McpDocsQueued[];
  hashes: Map<string, string>;
  stats: McpDocsCrawlStats | null;
};

export type McpDocsCrawlStore = {
  resume(): Promise<McpDocsResume>;
  enqueue(items: McpDocsQueued[]): Promise<void>;
  settle(records: McpDocsRecord[]): Promise<void>;
  progress(stats: McpDocsCrawlStats): Promise<boolean>;
  indexedTexts(): AsyncIterable<{ url: string; text: string }[]>;
  rewrite(url: string, text: string): Promise<void>;
};

export type McpDocsDocumentText = (file: { url: string; contentType: string; bytes: Uint8Array }) => Promise<string | null>;

export type McpDocsCrawlDeps = {
  fetchFor: (link: McpDocsStoredLink) => McpFetch;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  random: () => number;
  documentText: McpDocsDocumentText | null;
};

export type McpDocsCrawlRun = {
  config: McpDocsCrawlConfig;
  store: McpDocsCrawlStore;
  deps: McpDocsCrawlDeps;
  signal: AbortSignal;
};

export type McpDocsFetchPolicy = {
  hostConcurrency: number;
  minIntervalMs: number;
  timeoutMs: number;
  retries: number;
  retryBaseMs: number;
  maxRetryWaitMs: number;
};

export type McpDocsFetchDeps = {
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  random: () => number;
};

export type McpDocsFetchOk = {
  ok: true;
  url: URL;
  requested: URL;
  redirected: boolean;
  status: number;
  headers: Headers;
  contentType: string;
  bytes: Uint8Array;
  wireBytes: number;
  attempts: number;
};

export type McpDocsFetchFailure = {
  ok: false;
  status: "skipped" | "failed";
  reason: McpDocsReason;
  httpStatus: number;
  attempts: number;
  wireBytes: number;
};

export type McpDocsFetchOutcome = McpDocsFetchOk | McpDocsFetchFailure;

export type McpDocsFetchOptions = {
  maxBytes: number;
  accept?: string;
  follows?: (url: URL) => boolean;
  signal?: AbortSignal;
};

export type McpDocsHtml = {
  title: string;
  markdown: string;
  links: URL[];
  nav: URL[];
  next: URL[];
  canonical: URL | null;
  scripts: URL[];
  specs: URL[];
  jsShell: boolean;
  embedded: string[];
  generator: string;
};
