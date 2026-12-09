import "server-only";
import { NextResponse } from "next/server";
import { modelChain } from "@/lib/gateway/access/gate";
import { gatewayRoute, screenModelRequest, validRequest } from "@/lib/gateway/endpoints/pipeline";
import { anthropicPassthroughHeaders, apiKeyRequest } from "@/lib/gateway/protocols/messages";
import { dispatchMessages, streamMessages } from "@/lib/gateway/dispatch/messages-dispatch";
import { restoreClientJson, restoreClientMessagesStream } from "@/lib/gateway/safety/restore-client";
import { messagesRequestSchema } from "@/schemas/anthropic";
import { maxCostHeader } from "@/lib/gateway/billing/cost-cap";
import { messagesToolNames, runMcpMessages, streamMcpMessages, withMcpMessagesTools } from "@/lib/mcp/messages-loop";
import { mcpToolsetFor } from "@/lib/mcp/toolset";
import type { ModelRouteOptions } from "@/types/gateway";
import type { PublicPool } from "@/types/routing";

export function messagesRoute(pool: PublicPool, options: ModelRouteOptions = {}) {
  return gatewayRoute(async (req) => {
    const { principal, model, clean, output } = await screenModelRequest(
      req,
      options.screen ?? { pool, auth: apiKeyRequest(req) },
    );
    const request = validRequest(messagesRequestSchema, clean);
    const input = {
      principal,
      model,
      body: clean,
      request,
      aliases: modelChain(principal, model, clean),
      outputGuard: output,
      headers: anthropicPassthroughHeaders(req.headers),
    };
    const toolset = options.mcp === false ? null : await mcpToolsetFor(req, principal, messagesToolNames(clean));
    if (toolset) {
      const ctx = {
        principal,
        model,
        aliases: input.aliases,
        outputGuard: output,
        toolset,
        maxCost: maxCostHeader(req.headers),
        signal: req.signal,
      };
      const body = withMcpMessagesTools(clean, toolset);
      if (request.stream === true) {
        return restoreClientMessagesStream(principal.trace, await streamMcpMessages({ req, ctx, body, headers: input.headers }));
      }
      return NextResponse.json(restoreClientJson(principal.trace, await runMcpMessages(ctx, body, input.headers)));
    }
    if (request.stream === true) return restoreClientMessagesStream(principal.trace, await streamMessages({ ...input, req }));
    return NextResponse.json(restoreClientJson(principal.trace, await dispatchMessages(input)));
  });
}
