import "server-only";
import { createHash } from "node:crypto";
import { GateError } from "@/lib/gateway/errors";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import type { McpEndpointFeatures, McpEndpointTools } from "@/lib/mcp/endpoint";
import { MCP_SESSION_SUBSCRIPTIONS } from "@/lib/mcp/endpoint-session";
import { openMcpEventStream } from "@/lib/mcp/endpoint-stream";
import type { JsonMap } from "@/types/gateway";
import type { McpListenFilter } from "@/types/mcp";

export const MCP_LISTEN_POLL_MS = 60_000;
export const MCP_LISTEN_PER_CALLER = 16;
export const MCP_LISTEN_TOTAL = 1_000;

export type McpListenOptions = {
  signal: AbortSignal;
  owner: string;
  reload: () => Promise<McpEndpointTools | null>;
  filter: () => McpListenFilter;
  accepted?: (features: McpEndpointFeatures) => McpListenFilter;
  meta?: JsonMap;
  acknowledge?: boolean;
  pollMs?: number;
};

type Snapshot = { tools: string; prompts: string; resources: string; versions: Map<string, string> };

const holder = globalThis as typeof globalThis & { __llmhubMcpListeners?: Map<string, number> };

function listeners(): Map<string, number> {
  holder.__llmhubMcpListeners ??= new Map();
  return holder.__llmhubMcpListeners;
}

function openCount(): number {
  let total = 0;
  for (const count of listeners().values()) total += count;
  return total;
}

function claimSlot(owner: string): () => void {
  const counts = listeners();
  const current = counts.get(owner) ?? 0;
  if (current >= MCP_LISTEN_PER_CALLER || openCount() >= MCP_LISTEN_TOTAL) {
    throw new GateError(429, "concurrency_limit_exceeded", "too many open MCP notification streams for this key");
  }
  counts.set(owner, current + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (counts.get(owner) ?? 1) - 1;
    if (left > 0) counts.set(owner, left);
    else counts.delete(owner);
  };
}

export function acceptedListenFilter(requested: McpListenFilter, features: McpEndpointFeatures): McpListenFilter {
  const resources = features.resources;
  const uris = requested.resourceSubscriptions ?? [];
  return {
    ...(requested.toolsListChanged ? { toolsListChanged: true } : {}),
    ...(requested.promptsListChanged && features.prompts?.listChanged ? { promptsListChanged: true } : {}),
    ...(requested.resourcesListChanged && resources?.listChanged ? { resourcesListChanged: true } : {}),
    ...(uris.length && resources?.subscribe && resources.versions ? { resourceSubscriptions: uris.slice(0, MCP_SESSION_SUBSCRIPTIONS) } : {}),
  };
}

function hashOf(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}

async function snapshotOf(tools: McpEndpointTools, filter: McpListenFilter, signal: AbortSignal): Promise<Snapshot> {
  const features =
    filter.promptsListChanged || filter.resourcesListChanged || filter.resourceSubscriptions?.length ? await (tools.features?.() ?? {}) : {};
  const resources = features.resources;
  const [toolList, prompts, resourceMark, versions] = await Promise.all([
    filter.toolsListChanged ? tools.list(signal).then(hashOf) : "",
    filter.promptsListChanged && features.prompts ? features.prompts.list(undefined, signal).then(hashOf) : "",
    filter.resourcesListChanged && resources
      ? resources.fingerprint
        ? resources.fingerprint(signal)
        : resources.list(undefined, signal).then(hashOf)
      : "",
    filter.resourceSubscriptions?.length && resources?.versions
      ? resources.versions(filter.resourceSubscriptions, signal)
      : new Map<string, string>(),
  ]);
  return { tools: toolList, prompts, resources: resourceMark, versions };
}

function changes(before: Snapshot, after: Snapshot): { method: string; params: JsonMap }[] {
  const out: { method: string; params: JsonMap }[] = [];
  if (before.tools !== after.tools) out.push({ method: "notifications/tools/list_changed", params: {} });
  if (before.prompts !== after.prompts) out.push({ method: "notifications/prompts/list_changed", params: {} });
  if (before.resources !== after.resources) out.push({ method: "notifications/resources/list_changed", params: {} });
  for (const [uri, version] of after.versions) {
    if (before.versions.has(uri) && before.versions.get(uri) !== version)
      out.push({ method: "notifications/resources/updated", params: { uri } });
  }
  return out;
}

function sameFilter(a: McpListenFilter, b: McpListenFilter): boolean {
  return hashOf(a) === hashOf(b);
}

export type McpListWatch = {
  signal: AbortSignal;
  reload: () => Promise<McpEndpointTools | null>;
  filter: () => McpListenFilter;
  accepted?: (features: McpEndpointFeatures) => McpListenFilter;
  acknowledge?: (filter: McpListenFilter) => void;
  notify: (method: string, params: JsonMap) => boolean;
  close: () => void;
  pollMs?: number;
};

export function watchMcpLists(watch: McpListWatch): void {
  const { signal } = watch;
  void (async () => {
    const first = await watch.reload();
    if (!first) return watch.close();
    let filter = watch.filter();
    if (watch.accepted) filter = watch.accepted(await (first.features?.() ?? {}));
    watch.acknowledge?.(filter);
    let before = await snapshotOf(first, filter, signal);
    const tick = async () => {
      const tools = await watch.reload();
      if (!tools) return watch.close();
      const current = watch.accepted ? filter : watch.filter();
      const after = await snapshotOf(tools, current, signal);
      if (sameFilter(current, filter)) {
        for (const change of changes(before, after)) if (!watch.notify(change.method, change.params)) return;
      }
      filter = current;
      before = after;
    };
    let running = false;
    const timer = setInterval(() => {
      if (running || signal.aborted) return;
      running = true;
      tick()
        .catch((err) => logger.warn("mcp.listen_poll_failed", errorFields(err)))
        .finally(() => {
          running = false;
        });
    }, watch.pollMs ?? MCP_LISTEN_POLL_MS);
    timer.unref?.();
    if (signal.aborted) clearInterval(timer);
    signal.addEventListener("abort", () => clearInterval(timer), { once: true });
  })().catch((err) => {
    logger.warn("mcp.listen_failed", errorFields(err));
    watch.close();
  });
}

export function openListenStream(options: McpListenOptions): Response {
  const release = claimSlot(options.owner);
  const stream = openMcpEventStream(options.signal);
  stream.signal.addEventListener("abort", release, { once: true });
  const meta = options.meta ? { _meta: options.meta } : {};
  const notify = (method: string, params: JsonMap) => stream.send({ jsonrpc: "2.0", method, params: { ...meta, ...params } });
  watchMcpLists({
    signal: stream.signal,
    reload: options.reload,
    filter: options.filter,
    accepted: options.accepted,
    acknowledge: options.acknowledge ? (filter) => notify("notifications/subscriptions/acknowledged", { notifications: filter }) : undefined,
    notify,
    close: stream.close,
    pollMs: options.pollMs,
  });
  return stream.response;
}
