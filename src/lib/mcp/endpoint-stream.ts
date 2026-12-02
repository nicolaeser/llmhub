import "server-only";
import { holdLiveStream } from "@/lib/updates/live";
import type { JsonMap } from "@/types/gateway";

export const MCP_STREAM_HEARTBEAT_MS = 15_000;

export const MCP_EVENT_STREAM_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  "X-Accel-Buffering": "no",
};

export type McpEventStream = {
  response: Response;
  signal: AbortSignal;
  send(message: JsonMap): boolean;
  close(): void;
};

export function openMcpEventStream(
  outer: AbortSignal,
  headers: Record<string, string> = {},
  heartbeatMs = MCP_STREAM_HEARTBEAT_MS,
): McpEventStream {
  const encoder = new TextEncoder();
  const stopped = new AbortController();
  let finish = () => undefined as void;
  let write: (text: string) => boolean = () => false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      write = (text) => {
        if (!open) return false;
        try {
          controller.enqueue(encoder.encode(text));
          return true;
        } catch {
          finish();
          return false;
        }
      };
      const heartbeat = setInterval(() => write(": ping\n\n"), heartbeatMs);
      heartbeat.unref?.();
      let release = () => undefined as void;
      finish = () => {
        if (!open) return;
        open = false;
        clearInterval(heartbeat);
        release();
        outer.removeEventListener("abort", finish);
        stopped.abort();
        try {
          controller.close();
        } catch {
          return;
        }
      };
      outer.addEventListener("abort", finish, { once: true });
      release = holdLiveStream(finish);
      if (outer.aborted) finish();
    },
    cancel() {
      finish();
    },
  });
  return {
    response: new Response(stream, { headers: { ...MCP_EVENT_STREAM_HEADERS, ...headers } }),
    signal: stopped.signal,
    send: (message) => write(`event: message\ndata: ${JSON.stringify(message)}\n\n`),
    close: () => finish(),
  };
}
