import type { JsonMap } from "@/types/gateway";
import type { HostedTool, McpBuilderTemplate, McpDocsFetched, McpDocsPage, McpDraft, McpDraftServer } from "@/types/mcp";
import type { McpDocsCrawlView, McpDocsPageView } from "@/types/mcp-docs";

export type McpHttpMethod = HostedTool["method"];

export type McpDocsHit = {
  url: string;
  title: string;
  section: string;
  text: string;
  score: number;
};

export type McpDocsPageEntry = {
  url: string;
  title: string;
  kind: string;
  chars: number;
};

export type McpDocsPageSlice = {
  pages: McpDocsPageEntry[];
  total: number;
  next: number | null;
};

export type McpDocsLibrary = {
  pageCount: number;
  search(query: string, limit: number): Promise<McpDocsHit[]>;
  list(filter: string, cursor: number, limit: number): Promise<McpDocsPageSlice>;
  read(url: string): Promise<McpDocsPage | null>;
  fetch: ((url: string) => Promise<McpDocsFetched>) | null;
};

export type McpDocsChunkDraft = {
  ord: number;
  section: string;
  text: string;
  tokens: number;
};

export type McpEndpointHintParam = {
  name: string;
  type: string;
  required: boolean | null;
  location: string;
  description: string;
};

export type McpEndpointHint = {
  method: string;
  path: string;
  host?: string;
  pageUrl: string;
  anchor: string;
  section: string;
  params?: McpEndpointHintParam[];
};

export type McpOperationOrigin = "spec" | "hint" | "text" | "model";

export type McpOperationSource = {
  url: string;
  section: string;
  anchor: string;
  origin: McpOperationOrigin;
  offset: number;
};

export type McpOperationStatus = "pending" | "covered" | "skipped" | "failed";

export type McpOperationReason =
  | ""
  | "template"
  | "instruction"
  | "model"
  | "limit"
  | "convert"
  | "existing"
  | "no_answer"
  | "invalid"
  | "error"
  | "budget";

export type McpOperation = {
  id: string;
  method: McpHttpMethod;
  path: string;
  title: string;
  sources: McpOperationSource[];
  status: McpOperationStatus;
  tool: string;
  code: McpOperationReason;
  reason: string;
  attempts: number;
};

export type McpEmptyPage = {
  url: string;
  title: string;
  sections: string[];
  signal: boolean;
  examined: boolean;
};

export type McpCoverageMode = "spec" | "docs" | "mixed";

export type McpCoverage = {
  mode: McpCoverageMode;
  total: number;
  covered: number;
  skipped: number;
  failed: number;
  pending: number;
  operations: McpOperation[];
  emptyPages: McpEmptyPage[];
  extraTools: string[];
  specs: string[];
};

export type McpInventory = {
  operations: McpOperation[];
  emptyPages: McpEmptyPage[];
  basePath: string;
  specs: string[];
};

export type McpDiscoveredOperation = {
  method: McpHttpMethod;
  path: string;
  title: string;
  url: string;
};

export type McpCoverageState = {
  server: McpDraftServer | null;
  tools: HostedTool[];
  operations: McpOperation[];
  extraTools: string[];
  passes: number;
};

export type McpCoverageRun = {
  instruction: string;
  template: McpBuilderTemplate;
  library: McpDocsLibrary;
  state: McpCoverageState;
  limit: number;
  address: string;
  basePath: string;
  attachments: JsonMap[];
  deadline: number;
  contextOf: (operation: McpOperation) => Promise<string>;
  checkpoint: (state: McpCoverageState) => Promise<boolean>;
};

export type McpBuildStatus = "waiting" | "queued" | "indexing" | "drafting" | "done" | "failed" | "cancelled";

export type McpBuildPhase = "crawl" | "index" | "inventory" | "discover" | "server" | "draft" | "done";

export type McpBuildBudget = {
  modelCalls: number;
  inputTokens: number;
};

export type McpBuildUsage = {
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  exhausted: boolean;
};

export type McpBuildProgress = {
  phase: McpBuildPhase;
  done: number;
  total: number;
  chunks: number;
  discoverQueue: string[];
  discovered: number;
  attempts: number;
  usage: McpBuildUsage;
};

export type McpBuildInput = {
  template: McpBuilderTemplate;
  instruction: string;
  address: string;
  budget: McpBuildBudget;
};

export type McpBuildDraftState = Omit<McpCoverageState, "operations">;

export type McpBuildView = {
  id: string;
  crawlId: string;
  serverId: string | null;
  serverName: string;
  status: McpBuildStatus;
  error: string;
  attempts: number;
  createdAt: string;
  finishedAt: string | null;
  input: McpBuildInput;
  crawl: McpDocsCrawlView | null;
  docsStored: boolean;
  failures: McpDocsPageView[];
  progress: McpBuildProgress;
  coverage: McpCoverage | null;
  draft: McpDraft | null;
};
