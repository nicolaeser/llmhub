import "server-only";

import db from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { requireKnowledge } from "@/lib/rag/access";
import { visibleStore } from "@/lib/rag/console";
import { createSource, sourceView, updateSource } from "@/lib/rag/sources";
import { connectorFor } from "@/lib/rag/sync/connectors";
import { connectionForStore, connectorContext, providerOf, runtimeOf, visibleKnowledgeConnection } from "@/lib/rag/sync/connections";
import { publicSyncCode, syncCodeOf } from "@/lib/rag/sync/http";
import { browseSchema, sourceLocationSchemas, syncSourceCreateSchema, syncSourceUpdateSchema } from "@/schemas/knowledge-sync";
import type { ZodType } from "zod";
import type { JsonObject } from "@/lib/db/types";
import type { ConnectionProvider } from "@/types/knowledge";
import type { BrowseResult, SyncSourceSaved } from "@/types/knowledge-sync";

const BROWSE_ENTRIES = 500;
const BROWSE_TIMEOUT_MS = 20_000;
const BROWSE_REQUESTS = 30;

function parse<T>(schema: ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  return parsed.data;
}

function sourceConfig(
  provider: ConnectionProvider,
  input: { location: Record<string, unknown>; include: string[]; exclude: string[]; maxFileMb: number },
): JsonObject {
  const location = parse(sourceLocationSchemas[provider] as ZodType<Record<string, unknown>>, input.location);
  return JSON.parse(JSON.stringify({ ...location, include: input.include, exclude: input.exclude, maxFileMb: input.maxFileMb })) as JsonObject;
}

export async function createSyncSource(raw: unknown): Promise<SyncSourceSaved> {
  const session = await requireKnowledge("manage");
  const input = parse(syncSourceCreateSchema, raw);
  const store = await visibleStore(session, input.storeId);
  const connection = await connectionForStore(session, input.connectionId, store.orgId);
  const provider = providerOf(connection.provider);
  const config = sourceConfig(provider, input);
  const row = await createSource({
    storeId: store.id,
    folderId: input.folderId,
    connectionId: connection.id,
    kind: "sync",
    name: input.name,
    config,
    schedule: input.schedule,
    autoRemove: input.autoRemove,
    autoDiscover: false,
    createdBy: session.user.id,
    runNow: input.runNow,
  });
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_source.create",
    objectType: "knowledge_source",
    objectId: row.id,
    after: {
      kind: "sync",
      storeId: store.id,
      connectionId: connection.id,
      provider,
      name: input.name,
      config,
      schedule: input.schedule,
      autoRemove: input.autoRemove,
    },
  });
  return { source: await sourceView(row.id) };
}

export async function updateSyncSource(raw: unknown): Promise<SyncSourceSaved> {
  const session = await requireKnowledge("manage");
  const input = parse(syncSourceUpdateSchema, raw);
  const row = await db.orm.public.KnowledgeSource.where({ id: input.id }).first();
  if (!row || row.kind !== "sync") throw new Error("NOT_FOUND");
  const store = await visibleStore(session, row.storeId);
  const connection = await connectionForStore(session, row.connectionId ?? "", store.orgId);
  const provider = providerOf(connection.provider);
  const config = sourceConfig(provider, input);
  const configChanged = JSON.stringify(config) !== JSON.stringify(row.config);
  await updateSource(row, {
    folderId: input.folderId,
    name: input.name,
    config,
    schedule: input.schedule,
    autoRemove: input.autoRemove,
  });
  if (configChanged) await db.orm.public.KnowledgeSource.where({ id: row.id }).updateAndCount({ cursor: {} });
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_source.update",
    objectType: "knowledge_source",
    objectId: row.id,
    before: { name: row.name, folderId: row.folderId, config: row.config, schedule: row.schedule, autoRemove: row.autoRemove },
    after: { name: input.name, folderId: input.folderId, config, schedule: input.schedule, autoRemove: input.autoRemove },
  });
  return { source: await sourceView(row.id) };
}

export async function browseConnection(raw: unknown): Promise<BrowseResult> {
  const session = await requireKnowledge("manage");
  const input = parse(browseSchema, raw);
  const row = await visibleKnowledgeConnection(session, input.connectionId);
  if (row.status === "needs_auth") throw new Error("CONNECTION_NEEDS_AUTH");
  const runtime = runtimeOf(row);
  const ctx = connectorContext({
    runtime,
    signal: AbortSignal.timeout(BROWSE_TIMEOUT_MS),
    fileBytes: 0,
    budget: { requests: BROWSE_REQUESTS, bytes: 32 * 1024 * 1024, deadline: Date.now() + BROWSE_TIMEOUT_MS },
  });
  try {
    const entries = await connectorFor(runtime.provider).browse(ctx, input.location);
    return { entries: entries.slice(0, BROWSE_ENTRIES), truncated: entries.length > BROWSE_ENTRIES };
  } catch (err) {
    const code = syncCodeOf(err);
    if (code) throw new Error(publicSyncCode(code), { cause: err });
    throw err;
  }
}
