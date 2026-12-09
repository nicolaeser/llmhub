import { PLAYGROUND_SOURCES_OBJECT } from "@/lib/rag/playground-sources";
import type { PlaygroundMessage, PlaygroundReplay, PlaygroundSession, PlaygroundSource } from "@/types/playground";

export const STORAGE_KEY = "llmhub.playground.sessions";

const CURRENT_KEY = "llmhub.playground.current";

export function rememberedSessionId(): string | null {
  try {
    return window.sessionStorage.getItem(CURRENT_KEY);
  } catch {
    return null;
  }
}

export function rememberSessionId(id: string): boolean {
  try {
    window.sessionStorage.setItem(CURRENT_KEY, id);
    return true;
  } catch {
    return false;
  }
}

export function makeSession(model: string): PlaygroundSession {
  return {
    id: crypto.randomUUID(),
    title: "",
    model,
    system: "",
    messages: [],
    updatedAt: Date.now(),
  };
}

function isMsg(value: unknown): value is PlaygroundMessage {
  if (!value || typeof value !== "object") return false;
  const row = value as { role?: unknown; content?: unknown };
  if (row.role !== "user" && row.role !== "assistant") return false;
  return typeof row.content === "string" || Array.isArray(row.content);
}

function storedMessage(message: PlaygroundMessage): PlaygroundMessage {
  const sources = mergeSources([], message.sources);
  return { role: message.role, content: message.content, ...(sources.length ? { sources } : {}) };
}

export function parseSessions(raw: string): PlaygroundSession[] {
  const data = JSON.parse(raw) as unknown;
  if (!Array.isArray(data)) return [];
  const out: PlaygroundSession[] = [];
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== "string" || typeof row.updatedAt !== "number") continue;
    out.push({
      id: row.id,
      title: typeof row.title === "string" ? row.title : "",
      model: typeof row.model === "string" ? row.model : "",
      system: typeof row.system === "string" ? row.system : "",
      messages: Array.isArray(row.messages) ? row.messages.filter(isMsg).map(storedMessage) : [],
      updatedAt: row.updatedAt,
    });
  }
  return out;
}

export function titleFrom(messages: PlaygroundMessage[]): string {
  const first = messages.find((m) => m.role === "user");
  if (!first) return "";
  if (typeof first.content === "string") return first.content.trim().slice(0, 48);
  const text = first.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join(" ")
    .trim();
  return text.slice(0, 48);
}

export function replaySession(replay: PlaygroundReplay, model: string): PlaygroundSession {
  return {
    ...makeSession(model),
    title: titleFrom([...replay.history, { role: "user", content: replay.prompt.text }]),
    system: replay.system,
    messages: replay.history,
  };
}

export function parseTools(raw: string): unknown[] | undefined | "error" {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return Array.isArray(parsed) ? parsed : "error";
  } catch {
    return "error";
  }
}

function sourceOf(value: unknown): PlaygroundSource | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.file_id !== "string") return null;
  return {
    file_id: row.file_id,
    filename: typeof row.filename === "string" ? row.filename : "",
    score: typeof row.score === "number" ? row.score : 0,
    text: typeof row.text === "string" ? row.text : "",
  };
}

export function mergeSources(known: PlaygroundSource[], raw: unknown): PlaygroundSource[] {
  const added = (Array.isArray(raw) ? raw : []).map(sourceOf).filter((source): source is PlaygroundSource => source !== null);
  const merged = new Map(known.map((source) => [`${source.file_id}\u0000${source.text}`, source]));
  for (const source of added) merged.set(`${source.file_id}\u0000${source.text}`, source);
  return [...merged.values()].sort((a, b) => b.score - a.score);
}

export function requestMessages(messages: PlaygroundMessage[]): { role: PlaygroundMessage["role"]; content: PlaygroundMessage["content"] }[] {
  return messages.map(({ role, content }) => ({ role, content }));
}

export function withKnowledgeTool(tools: unknown[] | undefined, storeIds: readonly string[]): unknown[] | undefined {
  if (!storeIds.length) return tools;
  return [...(tools ?? []), { type: "file_search", vector_store_ids: [...storeIds] }];
}

export async function readAssistantStream(
  res: Response,
  onUpdate: (text: string) => void,
  onSources: (sources: PlaygroundSource[]) => void = () => undefined,
): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("stream");
  const decoder = new TextDecoder();
  let assistant = "";
  let leftover = "";
  let sources: PlaygroundSource[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    leftover += decoder.decode(value, { stream: true });
    const parts = leftover.split("\n");
    leftover = parts.pop() ?? "";
    for (const line of parts) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const json = JSON.parse(data) as {
          object?: string;
          results?: unknown;
          choices?: { delta?: { content?: string }; message?: { content?: string } }[];
        };
        if (json.object === PLAYGROUND_SOURCES_OBJECT) {
          sources = mergeSources(sources, json.results);
          onSources(sources);
          continue;
        }
        assistant +=
          json.choices?.[0]?.delta?.content ||
          json.choices?.[0]?.message?.content ||
          "";
        onUpdate(assistant);
      } catch {
        continue;
      }
    }
  }
  return assistant;
}
