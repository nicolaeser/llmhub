import { asRecord } from "@/lib/gateway/core";
import { sseData, sseEvent } from "@/lib/gateway/protocols/sse";
import { parseJsonOrNull } from "@/lib/utils/json";
import { cancelQuietly } from "@/lib/utils/streams";
import type { ChatStreamEvent } from "@/types/chat";
import type { JsonMap } from "@/types/gateway";
import type { McpBoundTool, McpCallRecord, McpStreamEnd, McpStreamSink, McpToolCall } from "@/types/mcp";

export const CHAT_PING = ": ping\n\n";

export const CHAT_STREAM_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  "X-Accel-Buffering": "no",
};

export const HUB_TOOL_START = "llmhub.chat.tool_start";
export const HUB_TOOL_END = "llmhub.chat.tool_end";
export const HUB_FAIL = "llmhub.chat.fail";

export const PIPE_TEXT_LIMIT = 64 * 1024;

export type ChatToolLabel = { server: string; serverName: string; tool: string; title: string };

export type ChatSinkState = { toolLimit: boolean; transcript: JsonMap[] | null };

export type PipeBlock = { event: string; data: JsonMap };

export function chatSse(event: ChatStreamEvent): string {
  return `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

function pipeText(text: string): string {
  return text.length > PIPE_TEXT_LIMIT ? text.slice(0, PIPE_TEXT_LIMIT) : text;
}

function imagesOf(record: McpCallRecord, imageTool: (bound: McpBoundTool) => boolean): JsonMap[] {
  if (!imageTool(record.bound)) return [];
  const images = asRecord(record.outcome.structured)?.images;
  return Array.isArray(images) ? images.flatMap((raw) => (asRecord(raw) ? [asRecord(raw)!] : [])) : [];
}

function searchResultsOf(record: McpCallRecord): JsonMap[] {
  const results = record.outcome.item?.results;
  if (!Array.isArray(results)) return [];
  return results.flatMap((raw) => {
    const hit = asRecord(raw);
    if (!hit) return [];
    return [
      {
        file_id: typeof hit.file_id === "string" ? hit.file_id : "",
        filename: typeof hit.filename === "string" ? hit.filename : "",
        text: typeof hit.text === "string" ? pipeText(hit.text) : "",
      },
    ];
  });
}

export type ChatSinkFailure = { message: string; code: string | null; cause: unknown };

export function chatLoopSink(input: {
  label: (bound: McpBoundTool) => ChatToolLabel;
  imageTool: (bound: McpBoundTool) => boolean;
  state: ChatSinkState;
  onDone: () => void;
  failureCode: (failure: ChatSinkFailure) => string;
}): McpStreamSink {
  let next = 0;
  return {
    start: () => [],
    chunk(chunk) {
      const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
      if (!choices.length && !asRecord(chunk.usage)) return [];
      return [sseData(chunk)];
    },
    toolStart(call: McpToolCall, bound: McpBoundTool) {
      const index = next++;
      const payload = { index, callId: call.id, ...input.label(bound), arguments: pipeText(call.arguments) };
      return { index, events: [sseEvent(HUB_TOOL_START, payload)] };
    },
    toolEnd(index, record) {
      const images = imagesOf(record, input.imageTool);
      const results = searchResultsOf(record);
      return [
        sseEvent(HUB_TOOL_END, {
          index,
          status: record.outcome.isError ? "error" : "ok",
          output: pipeText(record.outcome.text),
          ...(images.length ? { images } : {}),
          ...(results.length ? { results } : {}),
        }),
      ];
    },
    finish(end?: McpStreamEnd) {
      input.state.toolLimit = Boolean(end?.toolLimit);
      return [];
    },
    fail(message, code, cause) {
      return [sseEvent(HUB_FAIL, { code: input.failureCode({ message, code: code ?? null, cause }) })];
    },
    async done(transcript) {
      input.state.transcript = transcript;
      input.onDone();
    },
  };
}

export function parsePipeBlock(block: string): PipeBlock | null {
  let event = "";
  const data: string[] = [];
  for (const raw of block.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  if (!data.length) return null;
  const json = asRecord(parseJsonOrNull(data.join("\n")));
  return json ? { event, data: json } : null;
}

export async function* pipeBlocks(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<PipeBlock> {
  const decoder = new TextDecoder();
  let buffer = "";
  let drained = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        const parsed = parsePipeBlock(block);
        if (parsed) yield parsed;
      }
    }
    drained = true;
    buffer += decoder.decode();
    const parsed = buffer.trim() ? parsePipeBlock(buffer) : null;
    if (parsed) yield parsed;
  } finally {
    if (!drained) await cancelQuietly(reader);
  }
}
