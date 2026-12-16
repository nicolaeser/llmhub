import "server-only";
import { hostedAuth } from "@/lib/mcp/auth";
import { buildHostedRequest, hostedErrorCode } from "@/lib/mcp/hosted";
import { guardedFetch } from "@/lib/mcp/transport";
import { checkServerUrl } from "@/lib/mcp/url-guard";
import type { HostedTool, McpFetch, McpHostedAuth, McpProbeResult, McpServerRecord } from "@/types/mcp";

export const HOSTED_PROBE_TIMEOUT_MS = 10_000;

type Step = { status: number } | { error: string };

function requiredArgs(tool: HostedTool): string[] {
  const required = tool.inputSchema.required;
  return Array.isArray(required) ? required.filter((item): item is string => typeof item === "string") : [];
}

export function safeProbeTool(tools: readonly HostedTool[]): HostedTool | null {
  return tools.find((tool) => tool.method === "GET" && tool.action === "read" && !tool.path.includes("{") && !requiredArgs(tool).length) ?? null;
}

async function request(url: string, auth: McpHostedAuth, internal: boolean, fetchImpl: McpFetch): Promise<Step> {
  const verdict = checkServerUrl(url, internal);
  if (!verdict.ok) return { error: verdict.code };
  const target = new URL(url);
  for (const [name, value] of Object.entries(auth.query)) target.searchParams.set(name, value);
  try {
    const response = await fetchImpl(target.toString(), {
      method: "GET",
      headers: { Accept: "application/json", ...auth.headers },
      signal: AbortSignal.timeout(HOSTED_PROBE_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    return { status: response.status };
  } catch (err) {
    return { error: hostedErrorCode(err) };
  }
}

function authRefused(status: number): boolean {
  return status === 401 || status === 403;
}

function result(error: string): McpProbeResult {
  return { connected: !error, tools: [], serverName: "", error, transport: null, protocolVersion: "", era: null };
}

export async function probeHosted(record: McpServerRecord, fetchImpl: McpFetch = guardedFetch(record.internal)): Promise<McpProbeResult> {
  const auth = hostedAuth(record);
  const base = await request(record.url, auth, record.internal, fetchImpl);
  if ("error" in base) return result(base.error);
  const tool = safeProbeTool(record.spec.tools);
  const built = tool ? buildHostedRequest(record.url, tool, {}) : null;
  if (!built || "error" in built) {
    if (authRefused(base.status)) return result("MCP_AUTH_FAILED");
    return result(base.status >= 500 ? "MCP_HTTP_ERROR" : "");
  }
  const operation = await request(built.url, auth, record.internal, fetchImpl);
  if ("error" in operation) return result(operation.error);
  if (authRefused(operation.status)) return result("MCP_AUTH_FAILED");
  return result(operation.status >= 200 && operation.status < 300 ? "" : "MCP_HTTP_ERROR");
}
