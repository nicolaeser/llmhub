import type {
  ChatMessage,
  ChatMessageError,
  ChatMessagePart,
  ChatStreamEvent,
  ChatStreamEventName,
  ChatToolPart,
  ChatUsage,
} from "@/types/chat";

const EVENT_NAMES: ReadonlySet<string> = new Set<ChatStreamEventName>([
  "message.start",
  "text.delta",
  "reasoning.delta",
  "tool.start",
  "tool.end",
  "image",
  "citation",
  "usage",
  "title",
  "message.end",
  "error",
]);

export type SseParser = {
  push: (chunk: string | Uint8Array) => ChatStreamEvent[];
  flush: () => ChatStreamEvent[];
};

export function streamEvent(name: string, data: string): ChatStreamEvent | null {
  if (!EVENT_NAMES.has(name)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return { event: name, data: parsed } as ChatStreamEvent;
}

export function createSseParser(): SseParser {
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "";
  let dataLines: string[] = [];

  function dispatch(out: ChatStreamEvent[]) {
    if (dataLines.length) {
      const event = streamEvent(eventName || "message", dataLines.join("\n"));
      if (event) out.push(event);
    }
    eventName = "";
    dataLines = [];
  }

  function line(text: string, out: ChatStreamEvent[]) {
    if (text === "") {
      dispatch(out);
      return;
    }
    if (text.startsWith(":")) return;
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") eventName = value;
    else if (field === "data") dataLines.push(value);
  }

  function drain(final: boolean): ChatStreamEvent[] {
    const out: ChatStreamEvent[] = [];
    let start = 0;
    for (let index = 0; index < buffer.length; index += 1) {
      const char = buffer[index];
      if (char !== "\n" && char !== "\r") continue;
      if (char === "\r" && index === buffer.length - 1 && !final) break;
      line(buffer.slice(start, index), out);
      if (char === "\r" && buffer[index + 1] === "\n") index += 1;
      start = index + 1;
    }
    buffer = buffer.slice(start);
    if (final) {
      if (buffer) line(buffer, out);
      buffer = "";
      dispatch(out);
    }
    return out;
  }

  return {
    push(chunk) {
      buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      return drain(false);
    },
    flush() {
      buffer += decoder.decode();
      return drain(true);
    },
  };
}

export type ChatRun = {
  user: ChatMessage | null;
  assistant: ChatMessage | null;
  title: string | null;
  usage: ChatUsage | null;
  error: ChatMessageError | null;
  ended: boolean;
};

export const EMPTY_RUN: ChatRun = {
  user: null,
  assistant: null,
  title: null,
  usage: null,
  error: null,
  ended: false,
};

function withLastPart(
  parts: ChatMessagePart[],
  type: "text" | "reasoning",
  text: string,
): ChatMessagePart[] {
  const last = parts[parts.length - 1];
  if (last && last.type === type) {
    return [...parts.slice(0, -1), { ...last, text: last.text + text }];
  }
  if (type === "reasoning") return [...parts, { type: "reasoning", text, durationMs: null }];
  return [...parts, { type: "text", text }];
}

function withToolEnd(parts: ChatMessagePart[], end: Pick<ChatToolPart, "callId" | "status" | "output" | "durationMs">) {
  return parts.map((part) =>
    part.type === "tool" && part.callId === end.callId
      ? { ...part, status: end.status, output: end.output, durationMs: end.durationMs }
      : part,
  );
}

export function applyStreamEvent(message: ChatMessage, event: ChatStreamEvent): ChatMessage {
  switch (event.event) {
    case "text.delta":
      return event.data.text ? { ...message, parts: withLastPart(message.parts, "text", event.data.text) } : message;
    case "reasoning.delta":
      return event.data.text ? { ...message, parts: withLastPart(message.parts, "reasoning", event.data.text) } : message;
    case "tool.start":
      return {
        ...message,
        parts: [
          ...message.parts,
          { type: "tool", ...event.data, status: "running", output: null, durationMs: null },
        ],
      };
    case "tool.end":
      return { ...message, parts: withToolEnd(message.parts, event.data) };
    case "image":
      return {
        ...message,
        parts: [...message.parts, { type: "image", attachment: event.data.attachment, prompt: event.data.prompt }],
      };
    case "citation": {
      const citation: ChatMessagePart = { type: "citation", ...event.data };
      const known = message.parts.some((part) => part.type === "citation" && part.index === event.data.index);
      return {
        ...message,
        parts: known
          ? message.parts.map((part) => (part.type === "citation" && part.index === event.data.index ? citation : part))
          : [...message.parts, citation],
      };
    }
    case "usage":
      return { ...message, usage: event.data };
    case "error":
      return { ...message, error: event.data };
    case "message.end":
      return event.data.message;
    default:
      return message;
  }
}

export function startedAssistant(data: { id: string; model: string; createdAt: string }): ChatMessage {
  return {
    id: data.id,
    role: "assistant",
    createdAt: data.createdAt,
    model: data.model,
    parts: [],
    usage: null,
    finish: null,
    error: null,
  };
}

export function reduceRun(run: ChatRun, event: ChatStreamEvent): ChatRun {
  if (run.ended) return run;
  switch (event.event) {
    case "message.start":
      return { ...run, user: event.data.user, assistant: startedAssistant(event.data.assistant) };
    case "title":
      return { ...run, title: event.data.title };
    case "usage":
      return { ...run, usage: event.data, assistant: run.assistant ? applyStreamEvent(run.assistant, event) : null };
    case "error":
      return { ...run, error: event.data, assistant: run.assistant ? applyStreamEvent(run.assistant, event) : null };
    case "message.end":
      return { ...run, assistant: event.data.message, ended: true };
    default:
      return run.assistant ? { ...run, assistant: applyStreamEvent(run.assistant, event) } : run;
  }
}

export function reduceRunEvents(run: ChatRun, events: readonly ChatStreamEvent[]): ChatRun {
  return events.reduce(reduceRun, run);
}

export type RunCloseReason = "stopped" | "interrupted";

export const INTERRUPTED_CODE = "INTERRUPTED";

export function closeRun(run: ChatRun, reason: RunCloseReason): ChatRun {
  if (run.ended) return run;
  const assistant = run.assistant;
  if (!assistant) return { ...run, ended: true };
  const parts = assistant.parts.map((part) =>
    part.type === "tool" && part.status === "running" ? { ...part, status: "error" as const } : part,
  );
  const error =
    reason === "interrupted"
      ? (assistant.error ?? run.error ?? { code: INTERRUPTED_CODE, detail: "" })
      : assistant.error;
  return {
    ...run,
    ended: true,
    assistant: { ...assistant, parts, finish: reason === "stopped" ? "stopped" : "error", error },
  };
}

export function runMessages(
  run: ChatRun,
  pendingUser: ChatMessage | null,
  waiting: ChatMessage | null = null,
): ChatMessage[] {
  const user = run.user ?? pendingUser;
  const assistant = run.assistant ?? (run.ended ? null : waiting);
  return [...(user ? [user] : []), ...(assistant ? [assistant] : [])];
}
