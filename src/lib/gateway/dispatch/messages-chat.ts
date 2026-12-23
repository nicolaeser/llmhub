import "server-only";
import { GateError } from "@/lib/gateway/errors";
import { learnedChatLimits, withinChatLimits, withoutMedia } from "@/lib/gateway/protocols/chat-limits";
import { chatIncompatibility, messagesToChat } from "@/lib/gateway/protocols/messages";
import { CLAUDE_CODE_BILLING_PREFIX } from "@/lib/gateway/upstreams/claude";
import { speaksMuse } from "@/lib/gateway/upstreams/provider-kinds";
import { logger } from "@/lib/logging/logger";
import { SizedLru } from "@/lib/utils/sized-lru";
import type { ChatLimits, MessagesRequest } from "@/types/anthropic";
import type { JsonMap } from "@/types/gateway";
import type { ResolvedDeployment } from "@/types/routing";

export const CHAT_LIMITS_TTL_MS = 10 * 60_000;
const REMEMBERED_MODELS = 1_000;
const MAX_ADJUSTMENTS = 6;

const remembered = new SizedLru<{ limits: ChatLimits; until: number }>(REMEMBERED_MODELS);

type ChatTarget = Pick<ResolvedDeployment, "id" | "kind" | "model" | "provider_id">;

function targetKey(dep: ChatTarget): string {
  return JSON.stringify([dep.provider_id || dep.id, dep.model]);
}

function knownChatLimits(dep: ChatTarget, now = Date.now()): ChatLimits {
  const known = remembered.get(targetKey(dep));
  return known && known.until > now ? known.limits : {};
}

function rememberChatLimits(dep: ChatTarget, limits: ChatLimits, now = Date.now()): void {
  const lasting = { ...limits };
  delete lasting.outputRoom;
  if (Object.keys(lasting).length) remembered.set(targetKey(dep), { limits: lasting, until: now + CHAT_LIMITS_TTL_MS }, 1);
}

export function forgetChatLimits(): void {
  remembered.clear();
}

function withoutBillingBlock(request: MessagesRequest): MessagesRequest {
  if (!Array.isArray(request.system)) return request;
  return { ...request, system: request.system.filter((block) => !block.text.startsWith(CLAUDE_CODE_BILLING_PREFIX)) };
}

export function chatBodyFor(dep: ChatTarget, request: MessagesRequest, limits: ChatLimits = knownChatLimits(dep)): JsonMap {
  const shown = withoutMedia(withoutBillingBlock(request), limits.media);
  const issue = chatIncompatibility(shown, { webSearch: dep.kind === "codex" || speaksMuse(dep.kind) });
  if (issue) throw new GateError(400, "unsupported_parameter", issue);
  return withinChatLimits(messagesToChat(shown), limits);
}

export async function sendMessagesAsChat<T>(
  dep: ChatTarget,
  request: MessagesRequest,
  send: (body: JsonMap) => Promise<T>,
  finish: (body: JsonMap) => JsonMap = (body) => body,
): Promise<{ result: T; body: JsonMap }> {
  let limits = knownChatLimits(dep);
  for (let adjustments = 0; ; adjustments++) {
    const body = finish(chatBodyFor(dep, request, limits));
    try {
      const result = await send(body);
      if (adjustments) rememberChatLimits(dep, limits);
      return { result, body };
    } catch (err) {
      const learned = adjustments < MAX_ADJUSTMENTS ? learnedChatLimits(limits, err, body) : null;
      if (!learned) throw err;
      limits = learned;
      logger.info("gateway.chat_request_adjusted", { deployment: dep.id, provider: dep.provider_id, limits: Object.keys(limits).join(",") });
    }
  }
}
