import { getSession } from "@/lib/auth/session";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { env } from "@/lib/env";
import { readJSON } from "@/lib/http/api";
import { problemFromError, problemResponse } from "@/lib/http/problem";
import { streamChat } from "@/lib/gateway/dispatch/chat";
import { restoreClientChatStream } from "@/lib/gateway/safety/restore-client";
import {
  admit,
  allowModel,
  applyGuardrails,
  modelChain,
  modelOf,
  requestPath,
  withTrace,
} from "@/lib/gateway/access/gate";
import { sessionPrincipal } from "@/lib/gateway/access/principal";
import { streamMcpChat } from "@/lib/mcp/chat-loop";
import { FILE_SEARCH_RESULTS, takeFileSearchTool, withFileSearch, withFileSearchToolset } from "@/lib/rag/file-search-tool";
import { playgroundSearchStores, playgroundSink } from "@/lib/rag/playground-knowledge";
import type { JsonMap } from "@/types/gateway";

export const maxDuration = 300;

export async function POST(req: Request) {
  if (!isSameOriginRequest(req.headers, env.NEXT_PUBLIC_APP_URL)) {
    return problemResponse(req, "FORBIDDEN", { detail: "cross-site request rejected" });
  }
  const session = await getSession();
  if (session.error) return problemResponse(req, "UNAUTHORIZED");
  if (!hasPerm(session.permissions, PERMISSIONS.PLAYGROUND_USE)) {
    return problemResponse(req, "FORBIDDEN");
  }
  try {
    const body = await readJSON<JsonMap>(req);
    const model = modelOf(body);
    const principal = withTrace(sessionPrincipal(session.user), requestPath(req));
    allowModel(principal, model);
    await admit(principal);
    const { body: screened, output } = await applyGuardrails(body, principal);
    const { body: clean, tool: searchTool } = takeFileSearchTool(screened);
    const aliases = modelChain(principal, model, clean);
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
      const ctx = { principal, model, aliases, outputGuard: output, toolset: withFileSearchToolset(search, null), maxCost: null, signal: req.signal };
      const searchBody = withFileSearch({ ...clean, stream: true }, screened.tool_choice, clean.parallel_tool_calls);
      return restoreClientChatStream(principal.trace, await streamMcpChat({ req, ctx, body: searchBody, sink: async () => playgroundSink() }));
    }
    return restoreClientChatStream(
      principal.trace,
      await streamChat({
        req,
        principal,
        model,
        body: { ...clean, stream: true },
        aliases,
        outputGuard: output,
      }),
    );
  } catch (err) {
    return problemFromError(req, err);
  }
}
