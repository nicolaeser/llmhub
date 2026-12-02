import "server-only";
import { ZodError, type z } from "zod";
import { runWithAuditSource } from "@/lib/audit";
import prisma from "@/lib/db/prisma";
import { AuthError } from "@/lib/auth/errors";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { GateError } from "@/lib/gateway/errors";
import { isActionCode } from "@/lib/http/action-result";
import { ApiProblem } from "@/lib/http/problem";
import { normalizeProblemCode, problemSpec } from "@/lib/http/problem-codes";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { INVALID_PARAMS, McpEndpointError, type McpCallContext, type McpEndpointTools } from "@/lib/mcp/endpoint";
import { carriesStructuredContent, HUB_MCP_VERSION } from "@/lib/mcp/hub";
import { SYSTEM_ENTRY_NAME } from "@/lib/mcp/server-slug";
import { systemActor, type SystemActor } from "@/lib/mcp/system/access";
import { systemToolsFor } from "@/lib/mcp/system/registry";
import { inputSchemaOf, type SystemTool } from "@/lib/mcp/system/tool-kit";
import type { JsonMap, Principal } from "@/types/gateway";
import type { McpEndpointScope } from "@/types/mcp";

export const SYSTEM_MCP_INFO = { name: SYSTEM_ENTRY_NAME, title: "LLM Hub", version: HUB_MCP_VERSION };
export const SYSTEM_TOOL_TIMEOUT_MS = 30_000;
export const SYSTEM_RESULT_MAX_CHARS = 512 * 1024;
export const NO_SYSTEM_ACCESS_INSTRUCTIONS =
  "This credential has no LLM Hub system access. Create an MCP access token or connect an OAuth app with LLM Hub system permissions on the MCP page. The token must belong to your own console account, and that account must still hold the chosen permissions.";

export function systemToolCard(tool: SystemTool): JsonMap {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: inputSchemaOf(tool.input),
    annotations: {
      title: tool.title,
      readOnlyHint: tool.readOnly,
      ...(tool.readOnly ? {} : { destructiveHint: tool.destructive === true }),
      idempotentHint: tool.idempotent === true,
      openWorldHint: false,
    },
  };
}

export function systemInstructions(actor: SystemActor, scopeLabel: string): string {
  const session = actor.session;
  return [
    `LLM Hub system tools acting as console user ${session.user.username} (${scopeLabel}).`,
    `Every call runs with this account's current permissions, limited to the permissions chosen for this token: ${session.permissions.join(", ")}. A tool disappears as soon as the account loses its permission.`,
    "Company scope sees only that company; platform scope sees every company the account may see.",
    "Lists are paginated: pass next_cursor as cursor. Destructive tools need confirm: true, so confirm the target with the user first; clients that support elicitation are asked directly instead.",
    "API key secrets appear only once, in the result that creates them. New console users receive an emailed invitation; no password is ever returned. Request logs carry metadata only.",
    `Read tools stop after ${SYSTEM_TOOL_TIMEOUT_MS / 1000} seconds. Write tools always finish and report what actually happened, so do not repeat a write without checking its result.`,
  ].join("\n");
}

class ToolTimeout extends Error {
  constructor() {
    super("TIMEOUT");
    this.name = "ToolTimeout";
  }
}

class ToolCancelled extends Error {
  constructor() {
    super("CANCELLED");
    this.name = "ToolCancelled";
  }
}

function issuesText(error: ZodError): string {
  return error.issues
    .slice(0, 10)
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "arguments"}: ${issue.message}`)
    .join("; ");
}

function codeText(code: string): string {
  const normalized = normalizeProblemCode(code);
  return `${normalized}: ${problemSpec(normalized).title}`;
}

export function toolErrorText(err: unknown): { code: string; text: string } {
  if (err instanceof ToolTimeout) return { code: "TIMEOUT", text: `TIMEOUT: The read tool took longer than ${SYSTEM_TOOL_TIMEOUT_MS / 1000} seconds.` };
  if (err instanceof ToolCancelled) return { code: "CANCELLED", text: "CANCELLED: The request ended before the tool started. Nothing was changed." };
  if (err instanceof ApiProblem) return { code: err.code, text: `${err.code}: ${err.message}` };
  if (err instanceof AuthError) return { code: err.code, text: codeText(err.code) };
  if (err instanceof GateError) return { code: err.code, text: `${err.code}: ${err.message}` };
  if (err instanceof ZodError) return { code: "VALIDATION", text: `VALIDATION: ${issuesText(err)}` };
  if (err instanceof Error && isActionCode(err.message)) return { code: err.message, text: codeText(err.message) };
  return { code: "INTERNAL_ERROR", text: "INTERNAL_ERROR: The tool failed. Try again later." };
}

function failure(text: string): JsonMap {
  return { content: [{ type: "text", text }], isError: true };
}

function withDeadline<T>(work: Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<T> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new ToolTimeout());
    if (deadline.aborted) return abort();
    deadline.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => deadline.removeEventListener("abort", abort));
  });
}

function bounded<T>(tool: SystemTool, work: () => Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<T> {
  if (signal.aborted) return Promise.reject(new ToolCancelled());
  return tool.readOnly ? withDeadline(work(), signal, timeoutMs) : work();
}

export async function runSystemTool(
  actor: SystemActor,
  tool: SystemTool,
  args: unknown,
  signal: AbortSignal,
  protocolVersion: string,
  timeoutMs = SYSTEM_TOOL_TIMEOUT_MS,
): Promise<JsonMap> {
  const parsed = (tool.input as z.ZodType).safeParse(args);
  if (!parsed.success) return failure(`VALIDATION: ${issuesText(parsed.error)}`);
  const source = { channel: "mcp" as const, keyId: actor.keyId, keyKind: actor.keyKind, tool: tool.name };
  const started = Date.now();
  const trace = { tool: tool.name, keyId: actor.keyId, userId: actor.session.user.id };
  try {
    const output = await bounded(
      tool,
      () => runAsPrincipal(actor.session, () => runWithAuditSource(source, () => tool.run(parsed.data, actor.session))),
      signal,
      timeoutMs,
    );
    const json = JSON.stringify(output.data);
    if (json.length > SYSTEM_RESULT_MAX_CHARS) {
      logger.warn("mcp.system_tool", { ...trace, ms: Date.now() - started, ok: false, code: "RESULT_TOO_LARGE" });
      return failure("RESULT_TOO_LARGE: Narrow the filters or lower limit.");
    }
    logger.info("mcp.system_tool", { ...trace, ms: Date.now() - started, ok: true });
    const structured = carriesStructuredContent(protocolVersion) ? { structuredContent: output.data } : {};
    return { content: [{ type: "text", text: `${output.summary}\n\n${json}` }], ...structured, isError: false };
  } catch (err) {
    const { code, text } = toolErrorText(err);
    if (code === "INTERNAL_ERROR") logger.error("mcp.system_tool_failed", { ...trace, ...errorFields(err) });
    logger.warn("mcp.system_tool", { ...trace, ms: Date.now() - started, ok: false, code });
    return failure(text);
  }
}

function asksForConfirm(tool: SystemTool): boolean {
  const properties = inputSchemaOf(tool.input).properties;
  return Boolean(properties && typeof properties === "object" && "confirm" in properties);
}

export async function confirmedArgs(tool: SystemTool, args: JsonMap, context?: McpCallContext): Promise<JsonMap | null> {
  if (args.confirm === true || !asksForConfirm(tool) || !context?.canElicit()) return args;
  const answer = await context.elicit(`confirm:${tool.name}`, {
    mode: "form",
    message: `Confirm "${tool.title}" with these arguments: ${JSON.stringify(args).slice(0, 2000)}`,
    requestedSchema: { type: "object", properties: {} },
  });
  if (!answer) return args;
  return answer.action === "accept" ? { ...args, confirm: true } : null;
}

export function systemEndpointTools(actor: SystemActor | null, scopeLabel: () => Promise<string>): McpEndpointTools {
  return {
    info: SYSTEM_MCP_INFO,
    async instructions() {
      return actor ? systemInstructions(actor, await scopeLabel()) : NO_SYSTEM_ACCESS_INSTRUCTIONS;
    },
    async list() {
      return actor ? systemToolsFor(actor.session).map(systemToolCard) : [];
    },
    async call(name, args, signal, protocolVersion = "", context) {
      const tool = actor ? systemToolsFor(actor.session).find((item) => item.name === name) : undefined;
      if (!actor || !tool) throw new McpEndpointError(INVALID_PARAMS, `Unknown tool: ${name}`);
      const confirmed = await confirmedArgs(tool, args, context);
      if (!confirmed) return failure("DECLINED: The user did not confirm this change. Nothing was changed.");
      return runSystemTool(actor, tool, confirmed, signal, protocolVersion);
    },
  };
}

export async function systemMcpTools(principal: Principal, scope: McpEndpointScope): Promise<McpEndpointTools | null> {
  if (scope.kind !== "system") return null;
  const actor = await systemActor(principal);
  return systemEndpointTools(actor, () => (actor ? scopeLabelOf(actor) : Promise.resolve("")));
}

async function scopeLabelOf(actor: SystemActor): Promise<string> {
  if (!actor.companyId) return "platform scope";
  const company = await prisma.organization.findUnique({ where: { id: actor.companyId }, select: { alias: true } });
  return `company ${company?.alias ?? actor.companyId}`;
}
