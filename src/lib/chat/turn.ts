import { asRecord } from "@/lib/gateway/core";
import { displayText } from "@/lib/chat/messages";
import { cutTextWithEllipsis } from "@/lib/chat/text";
import { HUB_FAIL, HUB_TOOL_END, HUB_TOOL_START, type PipeBlock } from "@/lib/chat/stream";
import { parseJsonOrNull } from "@/lib/utils/json";
import type {
  ChatAttachment,
  ChatCitationPart,
  ChatFinish,
  ChatMessageError,
  ChatMessagePart,
  ChatReasoningPart,
  ChatStreamEvent,
  ChatToolPart,
  ChatUsage,
} from "@/types/chat";
import type { JsonMap } from "@/types/gateway";

export const CHAT_SNIPPET_CHARS = 600;
const ERROR_DETAIL_CHARS = 300;
const DENIED_CODES = new Set(["guardrail_blocked", "pii_blocked"]);

export type TurnImage = { fileId: string; prompt: string | null };

export type TurnSearchHit = { fileId: string; filename: string; text: string };

export type TurnToolEnd = { events: ChatStreamEvent[]; images: TurnImage[]; hits: TurnSearchHit[] };

export type TurnFailure = { code: string; message: string };

export type TurnOutcome = { finish: ChatFinish; error: ChatMessageError | null };

type ToolSlot = { part: ChatToolPart; startedAt: number; prompt: string | null };

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function errorDetail(message: string): string {
  return cutTextWithEllipsis(message.replace(/\s+/g, " ").trim(), ERROR_DETAIL_CHARS) || "The answer failed.";
}

function promptOf(argumentsJson: string): string | null {
  const prompt = asRecord(parseJsonOrNull(argumentsJson))?.prompt;
  return typeof prompt === "string" && prompt.trim() ? prompt : null;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function countOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function chatUsageOf(usage: JsonMap | null, extra: { costUsd: number | null; durationMs: number | null }): ChatUsage | null {
  if (!usage) return null;
  const prompt = count(usage.prompt_tokens);
  const completion = count(usage.completion_tokens);
  const total = count(usage.total_tokens) || prompt + completion;
  if (!prompt && !completion && !total) return null;
  return {
    prompt,
    completion,
    total,
    cached: countOrNull(asRecord(usage.prompt_tokens_details)?.cached_tokens),
    reasoning: countOrNull(asRecord(usage.completion_tokens_details)?.reasoning_tokens),
    costUsd: extra.costUsd,
    durationMs: extra.durationMs,
  };
}

export class ChatTurnBuilder {
  readonly parts: ChatMessagePart[] = [];
  finishReason: string | null = null;
  usage: JsonMap | null = null;
  failure: TurnFailure | null = null;
  toolRounds = 0;
  private reasoningAt: number | null = null;
  private tools = new Map<number, ToolSlot>();
  private callIds = new Set<string>();
  private citations = new Map<string, number>();
  private roundText = "";
  private inToolRound = false;

  constructor(private readonly now: () => number = Date.now) {}

  get running(): boolean {
    return [...this.tools.values()].some((slot) => slot.part.status === "running");
  }

  get modelRounds(): number {
    return this.toolRounds + (this.inToolRound ? 0 : 1);
  }

  get partialText(): string {
    return this.roundText;
  }

  take(block: PipeBlock): { events: ChatStreamEvent[]; end?: TurnToolEnd } {
    if (block.event === HUB_TOOL_START) return { events: this.toolStart(block.data) };
    if (block.event === HUB_TOOL_END) {
      const end = this.toolEnd(block.data);
      return { events: end.events, end };
    }
    if (block.event === HUB_FAIL) {
      this.fail({ code: text(block.data.code), message: text(block.data.message) });
      return { events: [] };
    }
    if (block.event) return { events: [] };
    return { events: this.chunk(block.data) };
  }

  chunk(json: JsonMap): ChatStreamEvent[] {
    const usage = asRecord(json.usage);
    if (usage) this.usage = usage;
    const choices = Array.isArray(json.choices) ? json.choices : [];
    const choice = asRecord(choices.find((item) => Number(asRecord(item)?.index ?? 0) === 0));
    this.inToolRound = false;
    if (!choice) return [];
    const events: ChatStreamEvent[] = [];
    const delta = asRecord(choice.delta) ?? {};
    const reasoning = text(delta.reasoning_content) || text(delta.reasoning);
    if (reasoning) events.push(...this.reasoning(reasoning));
    const content = text(delta.content);
    if (content) events.push(...this.text(content));
    if (typeof choice.finish_reason === "string" && choice.finish_reason) {
      this.endReasoning();
      this.finishReason = choice.finish_reason;
    }
    return events;
  }

  private last(): ChatMessagePart | undefined {
    return this.parts[this.parts.length - 1];
  }

  private reasoning(piece: string): ChatStreamEvent[] {
    const last = this.last();
    if (last?.type === "reasoning" && this.reasoningAt !== null) last.text += piece;
    else {
      this.parts.push({ type: "reasoning", text: piece, durationMs: null });
      this.reasoningAt = this.now();
    }
    return [{ event: "reasoning.delta", data: { text: piece } }];
  }

  private endReasoning(): void {
    if (this.reasoningAt === null) return;
    const open = [...this.parts].reverse().find((part): part is ChatReasoningPart => part.type === "reasoning");
    if (open && open.durationMs === null) open.durationMs = Math.max(0, this.now() - this.reasoningAt);
    this.reasoningAt = null;
  }

  private text(piece: string): ChatStreamEvent[] {
    this.endReasoning();
    const last = this.last();
    if (last?.type === "text") last.text += piece;
    else this.parts.push({ type: "text", text: piece });
    this.roundText += piece;
    return [{ event: "text.delta", data: { text: piece } }];
  }

  private callId(raw: string, index: number): string {
    const base = raw || `call_${index}`;
    const id = this.callIds.has(base) ? `${base}_${index}` : base;
    this.callIds.add(id);
    return id;
  }

  toolStart(data: JsonMap): ChatStreamEvent[] {
    this.endReasoning();
    const index = count(data.index);
    const raw = text(data.arguments);
    const part: ChatToolPart = {
      type: "tool",
      callId: this.callId(text(data.callId), index),
      server: text(data.server),
      serverName: text(data.serverName),
      tool: text(data.tool),
      title: text(data.title) || text(data.tool),
      arguments: displayText(raw),
      status: "running",
      output: null,
      durationMs: null,
    };
    this.parts.push(part);
    this.tools.set(index, { part, startedAt: this.now(), prompt: promptOf(raw) });
    this.roundText = "";
    if (!this.inToolRound) this.toolRounds += 1;
    this.inToolRound = true;
    const { callId, server, serverName, tool, title, arguments: args } = part;
    return [{ event: "tool.start", data: { callId, server, serverName, tool, title, arguments: args } }];
  }

  toolEnd(data: JsonMap): TurnToolEnd {
    const slot = this.tools.get(count(data.index));
    if (!slot) return { events: [], images: [], hits: [] };
    const part = slot.part;
    part.status = data.status === "ok" ? "ok" : "error";
    part.output = typeof data.output === "string" ? displayText(data.output) : null;
    part.durationMs = Math.max(0, this.now() - slot.startedAt);
    const images = (Array.isArray(data.images) ? data.images : []).flatMap((raw) => {
      const fileId = text(asRecord(raw)?.file_id);
      return fileId ? [{ fileId, prompt: slot.prompt }] : [];
    });
    const hits = (Array.isArray(data.results) ? data.results : []).flatMap((raw) => {
      const hit = asRecord(raw);
      const fileId = text(hit?.file_id);
      return hit && (fileId || text(hit.text)) ? [{ fileId, filename: text(hit.filename), text: text(hit.text) }] : [];
    });
    return {
      events: [{ event: "tool.end", data: { callId: part.callId, status: part.status, output: part.output, durationMs: part.durationMs } }],
      images,
      hits,
    };
  }

  image(attachment: ChatAttachment, prompt: string | null): ChatStreamEvent[] {
    this.endReasoning();
    this.parts.push({ type: "image", attachment, prompt });
    return [{ event: "image", data: { attachment, prompt } }];
  }

  cite(hits: readonly TurnSearchHit[], sourceOf: (fileId: string) => string): ChatStreamEvent[] {
    const events: ChatStreamEvent[] = [];
    for (const hit of hits) {
      const key = `${hit.fileId}\u0000${hit.text}`;
      if (this.citations.has(key)) continue;
      const index = this.citations.size + 1;
      this.citations.set(key, index);
      const citation: ChatCitationPart = {
        type: "citation",
        index,
        title: hit.filename || hit.fileId,
        source: sourceOf(hit.fileId),
        url: null,
        snippet: hit.text ? cutTextWithEllipsis(hit.text, CHAT_SNIPPET_CHARS) : null,
      };
      this.parts.push(citation);
      events.push({ event: "citation", data: { index, title: citation.title, source: citation.source, url: null, snippet: citation.snippet } });
    }
    return events;
  }

  fail(failure: TurnFailure): void {
    this.failure ??= { code: failure.code, message: failure.message };
  }

  close(stopped: boolean): void {
    this.endReasoning();
    const denied = !stopped && this.failure !== null && DENIED_CODES.has(this.failure.code);
    for (const slot of this.tools.values()) {
      if (slot.part.status !== "running") continue;
      slot.part.status = denied ? "denied" : "error";
      slot.part.durationMs = Math.max(0, this.now() - slot.startedAt);
    }
    for (let index = this.parts.length - 1; index >= 0; index--) {
      const part = this.parts[index]!;
      if ((part.type === "text" || part.type === "reasoning") && !part.text) this.parts.splice(index, 1);
    }
  }

  outcome(input: { stopped: boolean; toolLimit: boolean }): TurnOutcome {
    if (input.stopped) return { finish: "stopped", error: null };
    if (this.failure) {
      return { finish: "error", error: { code: (this.failure.code || "upstream_error").toUpperCase(), detail: errorDetail(this.failure.message) } };
    }
    if (this.finishReason === "content_filter") {
      return { finish: "error", error: { code: "CONTENT_FILTERED", detail: "The answer was blocked by the guardrail policy." } };
    }
    if (input.toolLimit) return { finish: "tool_limit", error: null };
    if (this.finishReason === "length") return { finish: "length", error: null };
    if (!this.finishReason) return { finish: "error", error: { code: "INCOMPLETE", detail: "The answer ended before it was complete." } };
    return { finish: "stop", error: null };
  }
}

function callIdsOf(message: JsonMap): string[] {
  return (Array.isArray(message.tool_calls) ? message.tool_calls : []).flatMap((call) => {
    const id = asRecord(call)?.id;
    return typeof id === "string" ? [id] : [];
  });
}

export function sealTranscript(messages: readonly JsonMap[]): JsonMap[] {
  const answered = new Set(messages.filter((message) => message.role === "tool").map((message) => text(message.tool_call_id)));
  const out: JsonMap[] = [];
  let open = new Set<string>();
  for (const message of messages) {
    if (message.role === "tool") {
      if (open.has(text(message.tool_call_id))) out.push(message);
      continue;
    }
    open = new Set();
    if (message.role !== "assistant") {
      out.push(message);
      continue;
    }
    const calls = (Array.isArray(message.tool_calls) ? message.tool_calls : []).filter((call) => answered.has(text(asRecord(call)?.id)));
    const copy: JsonMap = { ...message };
    if (calls.length) copy.tool_calls = calls;
    else delete copy.tool_calls;
    for (const id of callIdsOf(copy)) open.add(id);
    const hasContent = (typeof copy.content === "string" && copy.content.length > 0) || Array.isArray(copy.content);
    if (calls.length || hasContent) out.push(copy);
  }
  return out;
}

export function withPartialAnswer(transcript: readonly JsonMap[], partial: string): JsonMap[] {
  const last = transcript[transcript.length - 1];
  if (!partial || (last && last.role === "assistant" && !Array.isArray(last.tool_calls))) return [...transcript];
  return [...transcript, { role: "assistant", content: partial }];
}
