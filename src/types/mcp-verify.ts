import type { HostedSessionLogin, HostedTool, HostedVerificationStatus, McpServerView } from "@/types/mcp";

export type McpVerifySource = "plain" | "chained" | "example";

export type McpVerifySkip = "write" | "post" | "args" | "limit";

export type McpVerifyToolResult = {
  tool: string;
  status: HostedVerificationStatus | "skipped";
  source: McpVerifySource | null;
  skip: McpVerifySkip | null;
  httpStatus: number | null;
  code: string;
  inferred: boolean;
};

export type McpVerifySummary = {
  at: string;
  instanceId: string | null;
  calls: number;
  passed: number;
  failed: number;
  untested: number;
  skipped: number;
  inferred: number;
  capped: boolean;
  tools: McpVerifyToolResult[];
};

export type McpVerifyResult = {
  server: McpServerView;
  hosted: McpHostedToolsView;
  summary: McpVerifySummary;
};

export type McpHostedToolView = HostedTool & { required: string[] };

export type McpHostedToolsView = {
  serverId: string;
  baseUrl: string;
  headers: Record<string, string>;
  session: boolean;
  sessionConfig: HostedSessionLogin | null;
  sessionAllowed: boolean;
  tools: McpHostedToolView[];
};
