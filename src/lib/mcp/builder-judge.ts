import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { isBudgetError } from "@/lib/mcp/build-budget";
import { blocking } from "@/lib/mcp/builder-lint";
import { extractJson, renderHostedRequest } from "@/lib/mcp/hosted";
import type { JsonMap } from "@/types/gateway";
import type { HostedTool, McpDraftServer } from "@/types/mcp";
import type {
  McpJevCategory,
  McpJevIssue,
  McpJevSeverity,
  McpOperation,
  McpReviewLedger,
  McpReviewLesson,
  McpReviewStatus,
  McpReviewSummary,
} from "@/types/mcp-build";

export const JEV_BATCH_OPERATIONS = 6;
export const JEV_AGENT_STEPS = 3;
export const JEV_CONTEXT_CHARS = 8_000;
export const MAX_JEV_ISSUES = 10;
export const LESSON_THRESHOLD = 3;
export const MAX_LESSONS = 6;

const MAX_FIX_TEXTS = 30;
const MAX_FIELD = 120;
const MAX_TEXT = 400;
const MAX_FIX_KEY = 160;
const MAX_TOOL_JSON = 6_000;
const MAX_PREVIEW_BODY = 2_000;
const MAX_EXAMPLE_PROPERTIES = 16;

export const JEV_CATEGORIES: Record<McpJevCategory, string> = {
  operation_wrong: "the tool does something other than the listed operation",
  operation_invented: "the operation is not in the documentation at all",
  method_wrong: "the HTTP method differs from the documentation",
  path_wrong: "the path template differs from the documentation",
  base_url_wrong: "the request would go to the wrong host or base path",
  param_missing: "a documented parameter or body field is missing",
  param_invented: "a parameter or field the documentation does not list",
  param_location: "a parameter is sent in the wrong place (path, query, header, cookie, body)",
  param_type: "a parameter has the wrong type, format, or enum",
  param_required: "required and optional are marked wrong",
  query_style: "array or object query parameters are serialized differently from the documentation",
  body_encoding: "the body media type is wrong (JSON, form, multipart, XML, text, binary)",
  body_shape: "the body structure is wrong (nesting, wrapper, root array)",
  header_missing: "a header the call needs (other than the credential) is missing",
  auth_wrong: "the credential is handled wrongly, for example as a tool argument",
  action_wrong: "read, write, or delete does not match what the call does",
  response_wrong: "the response description, items pointer, or pagination is wrong",
  description_poor: "the description would mislead or not help a model choose the tool",
};

const CATEGORY_KEYS = Object.keys(JEV_CATEGORIES) as McpJevCategory[];
const SEVERITIES: McpJevSeverity[] = ["blocker", "major", "minor"];

const LESSON_TEXT: Record<McpJevCategory, string> = {
  operation_wrong: "Draft exactly the listed operation and match its documented purpose.",
  operation_invented: "Only draft operations the documentation describes.",
  method_wrong: "Use the HTTP method the documentation shows for each operation.",
  path_wrong: "Copy the documented path template exactly, relative to the base URL.",
  base_url_wrong: "Use the documented API base URL, not the address of the documentation site.",
  param_missing: "Include every documented parameter and body field of an operation.",
  param_invented: "Do not add parameters or fields the documentation does not list.",
  param_location: "Put each parameter where this API documents it: path, query, header, cookie, or body.",
  param_type: "Use the documented parameter types, formats, and enums.",
  param_required: "Mark parameters required exactly as the documentation does.",
  query_style: "Serialize array and object query parameters with the documented style and explode settings.",
  body_encoding: "Use the documented request media type: JSON, form, multipart, XML, text, or binary.",
  body_shape: "Match the documented request body structure, including nesting and wrapper fields.",
  header_missing: "Add headers this API requires on calls, such as version headers, as header parameters.",
  auth_wrong: "Leave credentials to the server login and never add them as tool arguments.",
  action_wrong: "Set action read for safe reads, write for creates and updates, and delete for deletes.",
  response_wrong: "Describe the documented success response and where its list items and next page are.",
  description_poor: "Write one clear sentence per tool that says what the call does.",
};

export const JEV_SYSTEM = `You are Jev, a strict reviewer of MCP tools that another model drafted from API documentation.
For every listed operation you get its documentation section, the compiled tool, and the HTTP request the tool would send for example arguments.
Judge only against the documentation. Use search_docs and read_page when the section does not settle a question. Never guess.
Return one JSON object and nothing else. No markdown.
Shape: {"reviews":[{"operation":"op1","pass":true,"score":0.9,"issues":[{"category":"param_location","severity":"major","field":"parameters.limit","problem":"what is wrong","fix":"what the drafter must change","evidence":"exact words quoted from the documentation"}]}]}
Rules:
- Return exactly one review for every listed operation, with its id.
- score is 0 to 1: how well the tool and its example request match the documentation.
- category is one of:
${CATEGORY_KEYS.map((key) => `  ${key}: ${JEV_CATEGORIES[key]}`).join("\n")}
- severity: blocker = the call fails or does something else; major = some documented uses fail or send wrong data; minor = cosmetic or a hint.
- pass is true when there is no blocker or major issue.
- evidence quotes the documentation word for word. An issue without evidence counts as minor.
- fix says concretely what to change, for example "send limit as a query parameter, not in the body".
- Do not report missing credentials or secrets in the example request; the server login adds them.`;

export const JEV_RESPONSE_FORMAT: JsonMap = {
  type: "json_schema",
  json_schema: {
    name: "mcp_tool_reviews",
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["reviews"],
      properties: {
        reviews: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["operation", "pass", "score", "issues"],
            properties: {
              operation: { type: "string" },
              pass: { type: "boolean" },
              score: { type: "number" },
              issues: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["category", "severity", "field", "problem", "fix", "evidence"],
                  properties: {
                    category: { type: "string", enum: CATEGORY_KEYS },
                    severity: { type: "string", enum: SEVERITIES },
                    field: { type: "string" },
                    problem: { type: "string" },
                    fix: { type: "string" },
                    evidence: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

export type JevVerdict = { score: number; issues: McpJevIssue[] };

export type JevItem = { operation: McpOperation; tool: HostedTool; context: string };

export type JevAsk = (system: string, prompt: string) => Promise<string>;

export type JevOutcome = { verdicts: Map<string, JevVerdict>; exhausted: boolean };

function asMap(value: unknown): JsonMap | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

function text(value: unknown, limit: number): string {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, limit) : "";
}

function clipped(value: string, size: number): string {
  return value.length > size ? `${value.slice(0, size)}\n[truncated]` : value;
}

function issueOf(raw: unknown): McpJevIssue | null {
  const record = asMap(raw);
  const category = CATEGORY_KEYS.find((key) => key === text(record?.category, 40));
  if (!record || !category) return null;
  const evidence = text(record.evidence, MAX_TEXT);
  const stated = SEVERITIES.find((severity) => severity === text(record.severity, 10)) ?? "major";
  return {
    category,
    severity: evidence ? stated : "minor",
    field: text(record.field, MAX_FIELD),
    problem: text(record.problem, MAX_TEXT),
    fix: text(record.fix, MAX_TEXT),
    evidence,
  };
}

export function readJevAnswer(answer: string, ids: ReadonlySet<string>): Map<string, JevVerdict> {
  const reply = asMap(extractJson(answer));
  const listed = Array.isArray(reply?.reviews) ? reply.reviews : [];
  const verdicts = new Map<string, JevVerdict>();
  for (const raw of listed) {
    const record = asMap(raw);
    const id = text(record?.operation, 64);
    if (!record || !ids.has(id) || verdicts.has(id)) continue;
    const issues = (Array.isArray(record.issues) ? record.issues : []).flatMap((entry) => issueOf(entry) ?? []).slice(0, MAX_JEV_ISSUES);
    const stated = typeof record.score === "number" && Number.isFinite(record.score) ? Math.min(1, Math.max(0, record.score)) : null;
    const score = stated ?? (blocking(issues) ? 0.4 : 0.9);
    verdicts.set(id, { score: blocking(issues) ? Math.min(score, 0.69) : score, issues });
  }
  return verdicts;
}

function sampleValue(schema: JsonMap | null, name: string, depth = 0): unknown {
  if (!schema) return "example";
  if (schema.example !== undefined) return schema.example;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (schema.const !== undefined) return schema.const;
  if (schema.default !== undefined) return schema.default;
  const type = Array.isArray(schema.type) ? schema.type.find((entry) => entry !== "null") : schema.type;
  if (type === "integer" || type === "number") return 1;
  if (type === "boolean") return true;
  if (type === "array") return depth < 2 ? [sampleValue(asMap(schema.items), name, depth + 1)] : [];
  if (type === "object") {
    const properties = asMap(schema.properties) ?? {};
    if (depth >= 2) return {};
    return Object.fromEntries(
      Object.entries(properties)
        .slice(0, 4)
        .map(([key, value]) => [key, sampleValue(asMap(value), key, depth + 1)]),
    );
  }
  if (schema.format === "date-time") return "2026-01-31T12:00:00Z";
  if (schema.format === "date") return "2026-01-31";
  if (schema.format === "binary") return { name: "file.txt", contentType: "text/plain", data: "aGVsbG8=" };
  return /id$/i.test(name) ? "123" : `example-${name}`.slice(0, 40);
}

export function exampleArgs(tool: HostedTool): JsonMap {
  const given = tool.examples?.[0];
  if (given) return given;
  const properties = asMap(tool.inputSchema.properties) ?? {};
  return Object.fromEntries(
    Object.entries(properties)
      .slice(0, MAX_EXAMPLE_PROPERTIES)
      .map(([name, schema]) => [name, sampleValue(asMap(schema), name)]),
  );
}

export type JevServer = Pick<McpDraftServer, "authType" | "authHeader">;

export function requestPreview(baseUrl: string, tool: HostedTool, args: JsonMap, server?: JevServer): string {
  let built: ReturnType<typeof renderHostedRequest>;
  try {
    built = renderHostedRequest(baseUrl || "https://api.invalid", {}, tool, args, server);
  } catch {
    return "The request could not be built.";
  }
  if ("error" in built) return `The request could not be built (${built.error}).`;
  const lines = [`${built.method} ${built.url}`];
  for (const [name, value] of Object.entries(built.headers)) lines.push(`${name}: ${value}`);
  if (built.body) lines.push("", clipped(built.body, MAX_PREVIEW_BODY));
  return lines.join("\n");
}

export function jevPrompt(items: JevItem[], baseUrl: string, server?: JevServer): string {
  const blocks = items.map(({ operation, tool, context }) => {
    const head = `### ${operation.id}: ${operation.method} ${operation.path}${operation.title ? ` — ${operation.title}` : ""}`;
    const args = exampleArgs(tool);
    const toolJson = clipped(JSON.stringify(tool), MAX_TOOL_JSON);
    return [
      head,
      `Documentation:\n${context ? clipped(context, JEV_CONTEXT_CHARS) : "No section text. Use search_docs to find it."}`,
      `Tool:\n${toolJson}`,
      `Example arguments: ${clipped(JSON.stringify(args), MAX_PREVIEW_BODY)}`,
      `Example request:\n${requestPreview(baseUrl, tool, args, server)}`,
    ].join("\n\n");
  });
  const base = baseUrl ? `API base URL: ${baseUrl}` : "";
  return [base, `Operations to review (${items.length}):`, blocks.join("\n\n---\n\n")].filter(Boolean).join("\n\n");
}

export async function judgeOperations(items: JevItem[], ask: JevAsk, baseUrl: string, server?: JevServer): Promise<JevOutcome> {
  const verdicts = new Map<string, JevVerdict>();
  for (let start = 0; start < items.length; start += JEV_BATCH_OPERATIONS) {
    const chunk = items.slice(start, start + JEV_BATCH_OPERATIONS);
    try {
      const answer = await ask(JEV_SYSTEM, jevPrompt(chunk, baseUrl, server));
      for (const [id, verdict] of readJevAnswer(answer, new Set(chunk.map((item) => item.operation.id)))) verdicts.set(id, verdict);
    } catch (err) {
      if (isBudgetError(err)) return { verdicts, exhausted: true };
      logger.warn("mcp.builder_jev_failed", { operations: chunk.length, ...errorFields(err) });
    }
  }
  return { verdicts, exhausted: false };
}

export function emptyLedger(enabled: boolean, model: string): McpReviewLedger {
  return { enabled, model, categories: {}, fixes: {} };
}

function fixKey(fix: string): string {
  return fix.trim().replace(/\s+/g, " ").slice(0, MAX_FIX_KEY);
}

export function recordIssues(ledger: McpReviewLedger, issues: readonly McpJevIssue[]): void {
  for (const entry of issues) {
    if (entry.severity === "minor") continue;
    ledger.categories[entry.category] = (ledger.categories[entry.category] ?? 0) + 1;
    const key = fixKey(entry.fix);
    if (!key) continue;
    const fixes = { ...(ledger.fixes[entry.category] ?? {}) };
    fixes[key] = (fixes[key] ?? 0) + 1;
    const kept = Object.entries(fixes)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_FIX_TEXTS);
    ledger.fixes[entry.category] = Object.fromEntries(kept);
  }
}

export function reviewLessons(ledger: McpReviewLedger | undefined): McpReviewLesson[] {
  if (!ledger) return [];
  return CATEGORY_KEYS.filter((category) => (ledger.categories[category] ?? 0) >= LESSON_THRESHOLD)
    .sort((a, b) => (ledger.categories[b] ?? 0) - (ledger.categories[a] ?? 0) || CATEGORY_KEYS.indexOf(a) - CATEGORY_KEYS.indexOf(b))
    .slice(0, MAX_LESSONS)
    .map((category) => {
      const top = Object.entries(ledger.fixes[category] ?? {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
      const repeated = top && top[1] >= 2 ? top : null;
      return {
        category,
        count: ledger.categories[category] ?? 0,
        advice: repeated ? repeated[0] : null,
        adviceCount: repeated ? repeated[1] : 0,
      };
    });
}

export function lessonsOf(ledger: McpReviewLedger | undefined): string[] {
  return reviewLessons(ledger).map(({ category, advice, adviceCount }) =>
    advice ? `${LESSON_TEXT[category]} Reviewer advice seen ${adviceCount} times: "${advice}"` : LESSON_TEXT[category],
  );
}

export function reviewSummary(ledger: McpReviewLedger, operations: readonly McpOperation[]): McpReviewSummary {
  const count = (status: McpReviewStatus) => operations.filter((operation) => operation.review?.status === status).length;
  return {
    enabled: ledger.enabled,
    model: ledger.model,
    passed: count("passed"),
    fixed: count("fixed"),
    unresolved: count("unresolved"),
    unreviewed: count("unreviewed"),
    categories: { ...ledger.categories },
    lessons: reviewLessons(ledger),
  };
}
