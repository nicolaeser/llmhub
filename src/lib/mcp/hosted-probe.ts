import "server-only";
import { hostedAuth } from "@/lib/mcp/auth";
import { hostedErrorCode, probeHostedTool } from "@/lib/mcp/hosted";
import { forgetHostedSession, hostedSessionTokens } from "@/lib/mcp/hosted-session";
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

function accessRefused(status: number): boolean {
  return status === 401 || status === 403;
}

function result(error: string): McpProbeResult {
  return { connected: !error, tools: [], serverName: "", error, transport: null, protocolVersion: "", era: null };
}

async function startHostedSession(record: McpServerRecord, auth: McpHostedAuth, fetchImpl: McpFetch): Promise<string> {
  if (!record.spec.session || !auth.login) return "";
  try {
    await hostedSessionTokens(
      record.url,
      record.internal,
      record.spec.session,
      auth.login,
      fetchImpl,
      AbortSignal.timeout(HOSTED_PROBE_TIMEOUT_MS),
      true,
    );
    return "";
  } catch (err) {
    return hostedErrorCode(err);
  }
}

export async function probeHosted(record: McpServerRecord, fetchImpl: McpFetch = guardedFetch(record.internal)): Promise<McpProbeResult> {
  const auth = hostedAuth(record);
  if (auth.login) forgetHostedSession(auth.login.key);
  const base = await request(record.url, auth, record.internal, fetchImpl);
  if ("error" in base) return result(base.error);
  const tool = safeProbeTool(record.spec.tools);
  if (!tool) {
    if (record.spec.session && auth.login) return result(await startHostedSession(record, auth, fetchImpl));
    if (accessRefused(base.status)) return result("MCP_AUTH_FAILED");
    return result(base.status >= 500 ? "MCP_HTTP_ERROR" : "");
  }
  const operation = await probeHostedTool(
    record.url,
    record.internal,
    record.spec,
    tool,
    {},
    AbortSignal.timeout(HOSTED_PROBE_TIMEOUT_MS),
    fetchImpl,
    auth,
  );
  if ("error" in operation) {
    if (operation.error === "VALIDATION")
      return result(accessRefused(base.status) ? "MCP_AUTH_FAILED" : base.status >= 500 ? "MCP_HTTP_ERROR" : "");
    return result(operation.error);
  }
  if (accessRefused(operation.status)) return result("MCP_AUTH_FAILED");
  return result(operation.status >= 200 && operation.status < 300 ? "" : "MCP_HTTP_ERROR");
}
