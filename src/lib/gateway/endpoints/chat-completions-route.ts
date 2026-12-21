import "server-only";
import { NextResponse } from "next/server";
import { recordUsage } from "@/lib/gateway/billing/billing";
import { cacheBypassed } from "@/lib/gateway/cache/response-cache";
import { cachedTokens, lookupChatCache, storeChatCache } from "@/lib/gateway/cache/chat-cache";
import { dispatchChat, screenChatOutput, streamChat } from "@/lib/gateway/dispatch/chat";
import { restoreClientJson, restoreClientChatStream } from "@/lib/gateway/safety/restore-client";
import { resolveChatFiles } from "@/lib/gateway/storage/file-refs";
import { modelChain, spendTag } from "@/lib/gateway/access/gate";
import { gatewayRoute, screenModelRequest } from "@/lib/gateway/endpoints/pipeline";
import { loadSettings } from "@/lib/settings/enterprise";
import { maxCostHeader } from "@/lib/gateway/billing/cost-cap";
import { asRecord } from "@/lib/gateway/core";
import { chatStreamSink, chatToolNames, runMcpChat, streamMcpChat, withMcpTools } from "@/lib/mcp/chat-loop";
import { mcpToolsetFor } from "@/lib/mcp/toolset";
import { GateError } from "@/lib/gateway/errors";
import { FILE_SEARCH, fileSearchStores, takeFileSearchTool, withFileSearch, withFileSearchToolset } from "@/lib/rag/file-search-tool";
import type { PublicPool } from "@/types/routing";

export function chatCompletionsRoute(pool: PublicPool) {
  return gatewayRoute(async (req) => {
    const { principal, model, clean: redacted, output } = await screenModelRequest(req, { pool });
    const resolved = await resolveChatFiles(redacted, principal);
    const { body: clean, tool: searchTool } = takeFileSearchTool(resolved);
    const aliases = modelChain(principal, model, clean);
    const several = typeof clean.n === "number" && clean.n > 1;
    if (searchTool && several) {
      throw new GateError(400, "invalid_request", "the file_search tool does not support n greater than 1", { param: "n" });
    }
    const callerTools = chatToolNames(clean);
    const mcpTools = several ? null : await mcpToolsetFor(req, principal, searchTool ? [...callerTools, FILE_SEARCH] : callerTools);
    const search = searchTool
      ? {
          principal,
          model,
          aliases,
          outputGuard: output,
          tool: searchTool,
          stores: await fileSearchStores(principal, searchTool),
          include: null,
        }
      : null;
    const toolset = search ? withFileSearchToolset(search, mcpTools) : mcpTools;
    if (toolset) {
      const ctx = {
        principal,
        model,
        aliases,
        outputGuard: output,
        toolset,
        maxCost: maxCostHeader(req.headers),
        signal: req.signal,
      };
      const withMcp = mcpTools ? withMcpTools(clean, mcpTools) : clean;
      const body = search ? withFileSearch(withMcp, resolved.tool_choice, clean.parallel_tool_calls) : withMcp;
      if (clean.stream === true) {
        const wantsUsage = asRecord(clean.stream_options)?.include_usage === true;
        return restoreClientChatStream(principal.trace, await streamMcpChat({ req, ctx, body, sink: async () => chatStreamSink(wantsUsage) }));
      }
      const run = await runMcpChat(ctx, body);
      return NextResponse.json(restoreClientJson(principal.trace, run.final), { headers: { "X-Hub-Cache": "BYPASS" } });
    }
    const settings = await loadSettings();
    if (clean.stream === true) {
      return restoreClientChatStream(
        principal.trace,
        await streamChat({
          req,
          principal,
          model,
          body: clean,
          aliases,
          outputGuard: output,
        }),
      );
    }
    const started = Date.now();
    const lookup =
      !cacheBypassed(req.headers, clean) && settings.cacheTtlSeconds > 0
        ? await lookupChatCache({
            pool,
            principal,
            model,
            body: clean,
            ttlSeconds: settings.cacheTtlSeconds,
            semantic: settings.semanticCache,
          })
        : null;
    if (lookup?.hit) {
      const { entry, similarity } = lookup.hit;
      const response = structuredClone(entry.response);
      const blocked = screenChatOutput(response, output, principal.trace);
      await recordUsage({
        principal,
        model,
        status: 200,
        outcome: blocked ? "guardrail_blocked" : "cache_hit",
        latencyMs: Date.now() - started,
        tag: spendTag(clean),
        response,
        responseCache: {
          event: similarity === null ? "hit" : "semantic_hit",
          savedTokens: entry.tokens,
          savedCost: entry.cost,
        },
      });
      return NextResponse.json(restoreClientJson(principal.trace, response), {
        headers: {
          "X-Hub-Cache": "HIT",
          ...(similarity === null ? {} : { "X-Hub-Cache-Similarity": similarity.toFixed(4) }),
        },
      });
    }
    const dispatched = await dispatchChat({
      principal,
      model,
      body: clean,
      aliases,
      outputGuard: output,
      responseCache: lookup ? { event: "miss" } : undefined,
    });
    if (lookup && !principal.trace?.guardBlocked) {
      await storeChatCache(lookup.slot, {
        response: dispatched.json,
        cost: dispatched.cost,
        tokens: cachedTokens(dispatched.usage),
      });
    }
    return NextResponse.json(restoreClientJson(principal.trace, dispatched.json), {
      headers: { "X-Hub-Cache": "MISS" },
    });
  });
}
