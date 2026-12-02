import "server-only";
import { Agent, setGlobalDispatcher } from "undici";
import { guardedConnector } from "@/lib/http/outbound-guard";
import { DEFAULT_OUTBOUND_PROTOCOL, outboundProtocol } from "@/lib/http/outbound-protocol";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import type { OutboundProtocol } from "@/types/settings";

export const OUTBOUND_SYNC_MS = 60_000;

type OutboundState = {
  protocol: OutboundProtocol;
  agent: Agent;
  timer?: ReturnType<typeof setInterval>;
};

const holder = globalThis as typeof globalThis & { __llmhubOutbound?: OutboundState };

export function outboundAgentOptions(protocol: OutboundProtocol): Agent.Options {
  const allowH2 = protocol === "http2";
  return { allowH2, connect: guardedConnector({ allowH2 }) };
}

export function activeOutboundProtocol(): OutboundProtocol | null {
  return holder.__llmhubOutbound?.protocol ?? null;
}

export function applyOutboundProtocol(protocol: OutboundProtocol): boolean {
  const current = holder.__llmhubOutbound;
  if (current?.protocol === protocol) return false;
  const agent = new Agent(outboundAgentOptions(protocol));
  setGlobalDispatcher(agent);
  holder.__llmhubOutbound = { ...current, protocol, agent };
  if (current) void current.agent.close().catch(() => undefined);
  logger.info("http.outbound_protocol", { protocol, previous: current?.protocol ?? null });
  return true;
}

export async function syncOutboundProtocol(load: () => Promise<unknown>): Promise<void> {
  try {
    applyOutboundProtocol(outboundProtocol(await load()));
  } catch (err) {
    logger.warn("http.outbound_protocol_failed", errorFields(err));
    if (!holder.__llmhubOutbound) applyOutboundProtocol(DEFAULT_OUTBOUND_PROTOCOL);
  }
}

export async function watchOutboundProtocol(
  load: () => Promise<unknown>,
  intervalMs = OUTBOUND_SYNC_MS,
): Promise<() => void> {
  await syncOutboundProtocol(load);
  const state = holder.__llmhubOutbound;
  if (!state) return () => undefined;
  clearInterval(state.timer);
  const timer = setInterval(() => void syncOutboundProtocol(load), intervalMs);
  timer.unref();
  state.timer = timer;
  return () => {
    clearInterval(timer);
    if (holder.__llmhubOutbound?.timer === timer) holder.__llmhubOutbound.timer = undefined;
  };
}
