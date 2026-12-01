import "server-only";

import { MAX_UPLOAD_BYTES } from "@/lib/http/api";
import { connectorFor } from "@/lib/rag/sync/connectors";
import { connectorContext, markConnection, runtimeOf, syncRuntime } from "@/lib/rag/sync/connections";
import { RUN_BUDGET_BYTES, RUN_BUDGET_MS, RUN_BUDGET_REQUESTS, filtersOf, runConnector } from "@/lib/rag/sync/engine";
import { recordOf } from "@/lib/rag/sync/files";
import { syncCodeOf } from "@/lib/rag/sync/http";
import type { SourceRunner } from "@/types/knowledge";

export const runSyncSource: SourceRunner = async (ctx) => {
  const row = await syncRuntime(ctx.source.connectionId, ctx.store.orgId);
  const runtime = runtimeOf(row);
  const connector = connectorFor(runtime.provider);
  const source = recordOf(ctx.source.config);
  const filters = filtersOf(source, MAX_UPLOAD_BYTES);
  const deadline = Date.now() + RUN_BUDGET_MS;
  const connection = connectorContext({
    runtime,
    signal: ctx.signal,
    fileBytes: filters.fileBytes,
    budget: { requests: RUN_BUDGET_REQUESTS, bytes: RUN_BUDGET_BYTES, deadline },
  });
  try {
    return await runConnector({ connector, connection, run: ctx, source, filters, autoRemove: ctx.source.autoRemove, deadline });
  } catch (err) {
    const code = syncCodeOf(err);
    if (code === "CONNECTION_NEEDS_AUTH") await markConnection(row.id, "needs_auth", code);
    else if (code === "CONNECTION_REJECTED" || code === "CONNECTION_URL_BLOCKED") await markConnection(row.id, "error", code);
    throw err;
  }
};
