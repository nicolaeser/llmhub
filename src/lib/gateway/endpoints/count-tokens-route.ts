import "server-only";
import { NextResponse } from "next/server";
import { modelChain, toGateError } from "@/lib/gateway/access/gate";
import { asNumber, asRecord, stringifyContent } from "@/lib/gateway/core";
import { estimateTokens } from "@/lib/gateway/billing/tokens";
import { withDeployment } from "@/lib/gateway/dispatch/chat";
import { chatBodyFor } from "@/lib/gateway/dispatch/messages-chat";
import { requestRoutingOverride } from "@/lib/gateway/dispatch/service-mode";
import { proxyJson, upstreamError } from "@/lib/gateway/dispatch/upstream";
import { gatewayRoute, screenModelRequest, validRequest } from "@/lib/gateway/endpoints/pipeline";
import { anthropicCountBody, nativeMessagesBody } from "@/lib/gateway/protocols/anthropic";
import { anthropicPassthroughHeaders, apiKeyRequest, messagesToChat } from "@/lib/gateway/protocols/messages";
import { chatToResponsesCountBody } from "@/lib/gateway/protocols/responses";
import { viaConnect } from "@/lib/gateway/upstreams/connect";
import { deploymentAuth } from "@/lib/gateway/upstreams/credentials";
import { isSignInKind, speaksAnthropic, speaksGoogle } from "@/lib/gateway/upstreams/provider-kinds";
import { messagesRequestSchema } from "@/schemas/anthropic";
import type { JsonMap, ModelRouteOptions } from "@/types/gateway";
import type { PublicPool } from "@/types/routing";

function estimatedInputTokens(chat: JsonMap): number {
  const messages = Array.isArray(chat.messages) ? chat.messages : [];
  const parts = messages.map((message) => stringifyContent(asRecord(message)?.content));
  for (const raw of messages) {
    const calls = asRecord(raw)?.tool_calls;
    if (Array.isArray(calls)) parts.push(JSON.stringify(calls));
  }
  if (Array.isArray(chat.tools)) parts.push(JSON.stringify(chat.tools));
  return estimateTokens(parts.filter(Boolean).join("\n"));
}

function rateLimited(err: unknown): boolean {
  return toGateError(err).status === 429;
}

const MISSING_ENDPOINT_STATUSES = new Set([404, 405, 501]);

function lacksCounting(kind: string, status: number): boolean {
  return kind !== "openai" && MISSING_ENDPOINT_STATUSES.has(status);
}

export function countTokensRoute(pool: PublicPool, options: ModelRouteOptions = {}) {
  return gatewayRoute(async (req) => {
    const { principal, model, clean } = await screenModelRequest(req, options.screen ?? { pool, auth: apiKeyRequest(req) });
    const request = validRequest(messagesRequestSchema, clean);
    const headers = anthropicPassthroughHeaders(req.headers);
    const estimate = () => estimatedInputTokens(messagesToChat(request));
    const routed = await withDeployment(
      modelChain(principal, model, clean),
      principal.routeLimits,
      async (dep, group) => {
        if (speaksAnthropic(dep.kind)) {
          const proxied = await proxyJson({
            dep,
            auth: await deploymentAuth(dep),
            path: "/v1/messages/count_tokens",
            body: anthropicCountBody(nativeMessagesBody(clean)),
            groupStrategy: group.strategy,
            headers,
          });
          if (proxied.status === 429) return estimate();
          if (proxied.status >= 400) throw upstreamError(proxied.status, proxied.json, proxied.headers);
          return asNumber(asRecord(proxied.json)?.input_tokens, 0);
        }
        const chat = chatBodyFor(dep, request);
        if (isSignInKind(dep.kind) || speaksGoogle(dep.kind) || viaConnect(dep)) return estimatedInputTokens(chat);
        const proxied = await proxyJson({
          dep,
          auth: await deploymentAuth(dep),
          path: "/responses/input_tokens",
          body: chatToResponsesCountBody(chat, dep.model || model),
          groupStrategy: group.strategy,
        });
        if (proxied.status === 429 || lacksCounting(dep.kind, proxied.status)) return estimatedInputTokens(chat);
        if (proxied.status >= 400) throw upstreamError(proxied.status, proxied.json, proxied.headers);
        return asNumber(asRecord(proxied.json)?.input_tokens, 0);
      },
      { strategy: requestRoutingOverride(clean), pool: principal.pool ?? pool, principal, request: clean, headers, health: false },
    ).catch((err: unknown) => {
      if (rateLimited(err)) return { result: estimate() };
      throw err;
    });
    return NextResponse.json({ input_tokens: routed.result });
  });
}
