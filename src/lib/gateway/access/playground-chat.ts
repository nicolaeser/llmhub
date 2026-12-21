import "server-only";
import { asRecord } from "@/lib/gateway/core";
import { streamChat } from "@/lib/gateway/dispatch/chat";
import { restoreClientChatStream } from "@/lib/gateway/safety/restore-client";
import { admit, allowModel, applyGuardrails, modelChain, modelOf, requestPath, toGateError, withTrace } from "@/lib/gateway/access/gate";
import { consolePrincipal } from "@/lib/gateway/access/principal";
import { streamMcpChat } from "@/lib/mcp/chat-loop";
import { FILE_SEARCH_RESULTS, takeFileSearchTool, withFileSearch, withFileSearchToolset } from "@/lib/rag/file-search-tool";
import { playgroundSearchStores, playgroundSink } from "@/lib/rag/playground-knowledge";
import type { AuthenticatedSession } from "@/types/auth";
import type { JsonMap } from "@/types/gateway";

export async function playgroundChat(req: Request, session: AuthenticatedSession, body: JsonMap): Promise<Response> {
  const model = modelOf(body);
  const principal = withTrace(consolePrincipal(session), requestPath(req));
  allowModel(principal, model);
  await admit(principal);
  const { body: screened, output } = await applyGuardrails(body, principal);
  const { body: clean, tool: searchTool } = takeFileSearchTool(screened);
  const aliases = modelChain(principal, model, clean);
  const wantsUsage = asRecord(clean.stream_options)?.include_usage === true;
  if (searchTool) {
    const search = {
      principal,
      model,
      aliases,
      outputGuard: output,
      tool: searchTool,
      stores: await playgroundSearchStores(session, searchTool.vectorStoreIds),
      include: [FILE_SEARCH_RESULTS],
    };
    const ctx = {
      principal,
      model,
      aliases,
      outputGuard: output,
      toolset: withFileSearchToolset(search, null),
      maxCost: null,
      signal: req.signal,
    };
    const searchBody = withFileSearch({ ...clean, stream: true }, screened.tool_choice, clean.parallel_tool_calls);
    let streamed: Response;
    try {
      streamed = await streamMcpChat({ req, ctx, body: searchBody, sink: async () => playgroundSink(wantsUsage) });
    } catch (err) {
      throw toGateError(err);
    }
    return restoreClientChatStream(principal.trace, streamed);
  }
  let streamed: Response;
  try {
    streamed = await streamChat({
      req,
      principal,
      model,
      body: { ...clean, stream: true },
      aliases,
      outputGuard: output,
    });
  } catch (err) {
    throw toGateError(err);
  }
  return restoreClientChatStream(principal.trace, streamed);
}
