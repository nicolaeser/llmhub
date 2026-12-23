import { asRecord, stringifyContent } from "@/lib/gateway/core";
import { GateError } from "@/lib/gateway/errors";
import type { ChatLimits, ChatMediaLimit, MessagesRequest } from "@/types/anthropic";
import type { JsonMap } from "@/types/gateway";

const UNRELATED_STATUSES = new Set([401, 402, 403, 408, 413, 429]);
const MIN_OUTPUT_ROOM = 1024;
const OUTPUT_ROOM_MARGIN = 64;

const GENERAL_REFUSAL = String.raw`(?!\W+(?:formats?|types?|urls?|sizes?|larger|of|in|for|with)\b(?!\s+(?:this|the|your)\b))`;

const IMAGE_REFUSAL = new RegExp(
  [
    String.raw`\btext[- ]only\b`,
    String.raw`\btext parts only\b`,
    String.raw`\bonly ['"\x60]?text['"\x60]? (?:content|parts?|messages?|inputs?)\b`,
    String.raw`\bimage_url\W{0,3} (?:is|are) (?:not supported${GENERAL_REFUSAL}|only supported by)`,
    String.raw`\b(?:images?|image inputs?|vision|multi-?modal(?: inputs?| data)?) (?:is|are) not (?:supported|enabled)${GENERAL_REFUSAL}`,
    String.raw`\b(?:not|n't) support (?:images?|vision|multi-?modal)\b${GENERAL_REFUSAL}`,
    String.raw`\bsupports? image inputs?\b`,
    String.raw`\bnot a multi-?modal model\b`,
    String.raw`\bat most 0 image`,
    String.raw`\bmissing data required for image input\b`,
    String.raw`\bunknown variant \W?image_url\b`,
  ].join("|"),
  "i",
);

const FILE_REFUSAL =
  /\bpart type:? ['"`]?file\b|\btype ['"`]?file['"`]? (?:is|are) not supported|\bunknown variant \W?file\b|\bunsupported content\[\]\.type\b|\b(?:files?|pdfs?|documents?)(?: inputs?)? (?:is|are) not supported\b|\b(?:not|n't) support (?:files?|pdfs?|documents?)\b|\binvalid message format\b/i;

const SYSTEM_POSITION_REFUSAL =
  /\bsystem (?:message|role|prompt)s?\b.{0,40}\b(?:at the (?:beginning|start)|(?:be|come) (?:the )?first)\b|\broles? must alternate\b/i;

const SCHEMA_REFUSAL =
  /\bjson schema conversion failed\b|\bfailed to (?:parse|compile|build|initialize) grammar\b|\bgrammar (?:error|compilation)\b|\bnot supported by xgrammar\b|\bunrecognized schema\b|\bunresolved \$ref\b|\bpattern must start with\b|\b(?:invalid|unsupported) (?:json |tool )?schema\b|\bschema\b.{0,60}\b(?:not supported|unsupported|too deeply nested)\b/i;

const EFFORT_REFUSAL = /\breasoning[_ .]?effort\b/i;
const TOOL_CHOICE_REFUSAL = /\btool[_ ]choice\b/i;
const FIELD_REFUSAL = /unrecognized|unknown|unsupported|unexpected|not (?:supported|permitted|allowed)|extra/i;
const OUTPUT_LIMIT_MENTION = /\bmax_(?:completion_|output_|new_)?tokens\b|\bcompletion\b/i;
const CONTEXT_WINDOW = /\b(?:maximum context length|context (?:window|length))\D{0,20}(\d{3,})/i;
const INPUT_TOKENS = /(\d+) (?:in the messages|input tokens|tokens from the input)/i;
const OUTPUT_CAP = /\b(?:supports? at most|less than or equal to|at most)\s*\W?(\d{2,})/i;

const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const HINT_FIELDS = ["prompt_cache_key", "user", "service_tier", "speed", "parallel_tool_calls"] as const;

const SCHEMA_MAPS = new Set(["properties", "$defs", "definitions"]);
const SCHEMA_CONSTRAINTS = new Set([
  "$schema",
  "$id",
  "pattern",
  "format",
  "propertyNames",
  "patternProperties",
  "not",
  "if",
  "then",
  "else",
  "dependentRequired",
  "dependentSchemas",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contains",
  "minContains",
  "maxContains",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minProperties",
  "maxProperties",
]);

export const IMAGE_NOTE = "[Image: not shown, because this model cannot see images.]";

function documentNote(title: unknown): string {
  const name = typeof title === "string" && title ? ` "${title}"` : "";
  return `[Document${name}: not shown, because this model cannot read PDF files. Its text has to be extracted with a tool or pasted.]`;
}

function noted(block: JsonMap, limit: ChatMediaLimit): JsonMap {
  if (block.type === "image" && limit === "all") return { type: "text", text: IMAGE_NOTE };
  if (block.type === "document" && asRecord(block.source)?.type !== "text") return { type: "text", text: documentNote(block.title) };
  if (block.type === "tool_result" && Array.isArray(block.content)) {
    return { ...block, content: block.content.map((inner: unknown) => notedInner(inner, limit)) };
  }
  return block;
}

function notedInner(inner: unknown, limit: ChatMediaLimit): unknown {
  const block = asRecord(inner);
  return block ? noted(block, limit) : inner;
}

export function withoutMedia(request: MessagesRequest, limit: ChatMediaLimit | undefined): MessagesRequest {
  if (!limit) return request;
  const messages = request.messages.map((message) =>
    typeof message.content === "string" ? message : { ...message, content: message.content.map((block) => noted(block as JsonMap, limit)) },
  );
  return { ...request, messages } as MessagesRequest;
}

function messagesOf(body: JsonMap): JsonMap[] {
  return (Array.isArray(body.messages) ? body.messages : []).map(asRecord).filter((message): message is JsonMap => message !== null);
}

function hasPart(body: JsonMap, types: readonly string[]): boolean {
  return messagesOf(body).some(
    (message) => Array.isArray(message.content) && message.content.some((part: unknown) => types.includes(String(asRecord(part)?.type))),
  );
}

function isInstruction(message: JsonMap): boolean {
  return message.role === "system" || message.role === "developer";
}

function hasLaterInstruction(body: JsonMap): boolean {
  return messagesOf(body).some((message, index) => index > 0 && isInstruction(message));
}

function hasAdjacentUsers(body: JsonMap): boolean {
  return messagesOf(body).some((message, index, all) => index > 0 && message.role === "user" && all[index - 1]?.role === "user");
}

function partsOf(content: unknown): unknown[] {
  if (Array.isArray(content)) return content;
  return typeof content === "string" && content ? [{ type: "text", text: content }] : [];
}

function joinedContent(left: unknown, right: unknown): unknown {
  if (typeof left === "string" && typeof right === "string") return [left, right].filter(Boolean).join("\n\n");
  return [...partsOf(left), ...partsOf(right)];
}

function withInstructionsInTurns(body: JsonMap): JsonMap {
  const out: JsonMap[] = [];
  for (const message of messagesOf(body)) {
    const previous = out.at(-1);
    if (isInstruction(message) && (!previous || isInstruction(previous))) {
      if (previous) previous.content = joinedContent(stringifyContent(previous.content), stringifyContent(message.content));
      else out.push({ ...message, role: "system" });
      continue;
    }
    const turn = isInstruction(message)
      ? { role: "user", content: `<system-reminder>\n${stringifyContent(message.content)}\n</system-reminder>` }
      : { ...message };
    if (turn.role === "user" && previous?.role === "user") previous.content = joinedContent(previous.content, turn.content);
    else out.push(turn);
  }
  return { ...body, messages: out };
}

function plainSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(plainSchema);
  const rec = asRecord(schema);
  if (!rec) return schema;
  const out: JsonMap = {};
  for (const [key, value] of Object.entries(rec)) {
    if (SCHEMA_CONSTRAINTS.has(key)) continue;
    if (key === "$ref" && !String(value).startsWith("#")) continue;
    if (key === "enum" || key === "const" || key === "default" || key === "examples") out[key] = value;
    else if (SCHEMA_MAPS.has(key) && asRecord(value)) {
      out[key] = Object.fromEntries(Object.entries(asRecord(value)!).map(([name, inner]) => [name, plainSchema(inner)]));
    } else out[key] = plainSchema(value);
  }
  return out;
}

function withPlainSchemas(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools;
  return tools.map((raw: unknown) => {
    const tool = asRecord(raw);
    const fn = asRecord(tool?.function);
    if (!tool || !fn) return raw;
    const plain: JsonMap = { ...fn, parameters: plainSchema(fn.parameters) };
    delete plain.strict;
    return { ...tool, function: plain };
  });
}

export function withinChatLimits(body: JsonMap, limits: ChatLimits): JsonMap {
  let out: JsonMap = { ...body };
  if (limits.instructionsInTurns) out = withInstructionsInTurns(out);
  if (limits.plainSchemas) out.tools = withPlainSchemas(out.tools);
  if (limits.freeToolChoice) delete out.tool_choice;
  if (limits.withoutHints) for (const field of HINT_FIELDS) delete out[field];
  if (typeof out.reasoning_effort === "string" && limits.efforts && out.reasoning_effort in limits.efforts) {
    const effort = limits.efforts[out.reasoning_effort];
    if (effort) out.reasoning_effort = effort;
    else delete out.reasoning_effort;
  }
  const output = Math.min(limits.outputCap ?? Infinity, limits.outputRoom ?? Infinity);
  if (typeof out.max_tokens === "number" && out.max_tokens > output) out.max_tokens = output;
  if (out.tools === undefined) delete out.tools;
  return out;
}

function mediaLimit(message: string, body: JsonMap, known: ChatMediaLimit | undefined): ChatMediaLimit | null {
  if (known === "all") return null;
  if (IMAGE_REFUSAL.test(message)) return hasPart(body, ["image_url", "file"]) ? "all" : null;
  return FILE_REFUSAL.test(message) && hasPart(body, ["file"]) ? "files" : null;
}

function effortLimits(message: string, effort: string, known: Record<string, string | null> = {}): Record<string, string | null> {
  const refused = [...Object.keys(known), effort];
  const offered = EFFORT_LEVELS.filter((level) => !refused.includes(level) && new RegExp(String.raw`\b${level}\b`, "i").test(message));
  const wanted = EFFORT_LEVELS.indexOf(effort as (typeof EFFORT_LEVELS)[number]);
  const lower = offered.filter((level) => EFFORT_LEVELS.indexOf(level) < wanted).at(-1);
  const replacement = lower ?? offered[0] ?? null;
  return Object.fromEntries(refused.map((level) => [level, replacement]));
}

function outputLimit(message: string, requested: number): Pick<ChatLimits, "outputCap" | "outputRoom"> | null {
  if (!OUTPUT_LIMIT_MENTION.test(message)) return null;
  const window = Number(CONTEXT_WINDOW.exec(message)?.[1]);
  const input = Number(INPUT_TOKENS.exec(message)?.[1]);
  if (window && input) {
    const room = window - input - OUTPUT_ROOM_MARGIN;
    return room >= MIN_OUTPUT_ROOM && room < requested ? { outputRoom: room } : null;
  }
  const cap = Number(OUTPUT_CAP.exec(message)?.[1]);
  return cap && cap < requested ? { outputCap: cap } : null;
}

function refusesHint(message: string, body: JsonMap): boolean {
  if (!FIELD_REFUSAL.test(message)) return false;
  return HINT_FIELDS.some((field) => body[field] !== undefined && new RegExp(String.raw`(?:['"\x60]|\.)${field}(?:['"\x60:]|$)`).test(message));
}

export function learnedChatLimits(limits: ChatLimits, err: unknown, body: JsonMap): ChatLimits | null {
  if (!(err instanceof GateError) || err.code !== "upstream_error" || err.requestScoped || UNRELATED_STATUSES.has(err.status)) return null;
  const { message } = err;
  const media = mediaLimit(message, body, limits.media);
  if (media) return { ...limits, media };
  if (!limits.instructionsInTurns && SYSTEM_POSITION_REFUSAL.test(message) && (hasLaterInstruction(body) || hasAdjacentUsers(body))) {
    return { ...limits, instructionsInTurns: true };
  }
  if (typeof body.reasoning_effort === "string" && (err.param === "reasoning_effort" || EFFORT_REFUSAL.test(message))) {
    return { ...limits, efforts: effortLimits(message, body.reasoning_effort, limits.efforts) };
  }
  const output = typeof body.max_tokens === "number" ? outputLimit(message, body.max_tokens) : null;
  if (output) return { ...limits, ...output };
  if (!limits.freeToolChoice && TOOL_CHOICE_REFUSAL.test(message) && body.tool_choice !== undefined && body.tool_choice !== "none") {
    return { ...limits, freeToolChoice: true };
  }
  if (!limits.plainSchemas && Array.isArray(body.tools) && SCHEMA_REFUSAL.test(message)) return { ...limits, plainSchemas: true };
  if (!limits.withoutHints && refusesHint(message, body)) return { ...limits, withoutHints: true };
  return null;
}
