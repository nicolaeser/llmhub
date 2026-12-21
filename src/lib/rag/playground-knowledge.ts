import "server-only";

import db from "@/lib/db/prisma";
import { requirePermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { companyOf, inCompany } from "@/lib/auth/scope";
import { GateError } from "@/lib/gateway/errors";
import { sseData } from "@/lib/gateway/protocols/sse";
import { chatStreamSink } from "@/lib/mcp/chat-loop";
import { assertKnowledgeEnabled, sessionKnowledgeAccess } from "@/lib/rag/access";
import { searchableStore } from "@/lib/rag/api";
import { isFileSearchBound } from "@/lib/rag/file-search-tool";
import { PLAYGROUND_SOURCES_OBJECT } from "@/lib/rag/playground-sources";
import type { AuthenticatedSession } from "@/types/auth";
import type { JsonMap } from "@/types/gateway";
import type { McpStreamSink } from "@/types/mcp";
import type { PlaygroundKnowledgeBase } from "@/types/playground";
import type { SearchableStore } from "@/types/rag";

export const MAX_PLAYGROUND_KNOWLEDGE_BASES = 200;
export const MAX_SOURCE_TEXT = 600;

export function seesKnowledge(session: Pick<AuthenticatedSession, "permissions">): boolean {
  return hasPerm(session.permissions, PERMISSIONS.KNOWLEDGE_READ) || hasPerm(session.permissions, PERMISSIONS.KNOWLEDGE_MANAGE);
}

function unexpired(now: Date) {
  return db.orm.public.VectorStore.where((store, { fns }) => fns.or(store.expiresAt.isNull(), store.expiresAt.gt(now)));
}

export async function loadPlaygroundKnowledge(): Promise<{ knowledgeBases: PlaygroundKnowledgeBase[] }> {
  const session = await requirePermission(PERMISSIONS.PLAYGROUND_USE);
  if (!seesKnowledge(session) || !(await sessionKnowledgeAccess(session)).enabled) return { knowledgeBases: [] };
  const company = companyOf(session);
  const rows = await unexpired(new Date())
    .where(company ? { orgId: company } : {})
    .select("id", "name")
    .include("org", (org) => org.select("alias"))
    .orderBy([(store) => store.name.asc(), (store) => store.id.asc()])
    .limit(MAX_PLAYGROUND_KNOWLEDGE_BASES)
    .all();
  return { knowledgeBases: rows.map((row) => ({ id: row.id, name: row.name, orgName: row.org?.alias ?? "" })) };
}

export async function playgroundSearchStores(
  session: AuthenticatedSession,
  ids: readonly string[],
  now = new Date(),
): Promise<SearchableStore[]> {
  if (!seesKnowledge(session)) throw new GateError(403, "permission_denied", "knowledge bases need the knowledge read permission");
  if (!(await sessionKnowledgeAccess(session)).enabled) {
    throw new GateError(403, "permission_denied", "knowledge bases are not enabled for this account; ask an administrator to enable them");
  }
  const unique = [...new Set(ids)];
  const rows = await unexpired(now)
    .where((store) => store.id.in(unique))
    .all();
  const visible = rows.filter((row) => inCompany(session, row.orgId));
  const found = new Set(visible.map((row) => row.id));
  const missing = unique.find((id) => !found.has(id));
  if (missing) throw new GateError(404, "not_found", `vector store ${missing} not found`, { param: "vector_store_ids" });
  for (const orgId of new Set(visible.map((row) => row.orgId ?? null))) await assertKnowledgeEnabled(orgId);
  return visible.map(searchableStore);
}

function sourcesOf(item: JsonMap | undefined): JsonMap[] {
  const results = Array.isArray(item?.results) ? item.results : [];
  return results.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const hit = raw as JsonMap;
    const text = typeof hit.text === "string" ? hit.text : "";
    return [
      {
        file_id: typeof hit.file_id === "string" ? hit.file_id : "",
        filename: typeof hit.filename === "string" ? hit.filename : "",
        score: typeof hit.score === "number" ? hit.score : 0,
        text: text.length > MAX_SOURCE_TEXT ? `${text.slice(0, MAX_SOURCE_TEXT)}…` : text,
      },
    ];
  });
}

export function playgroundSink(wantsUsage = false): McpStreamSink {
  const chat = chatStreamSink(wantsUsage);
  return {
    ...chat,
    toolEnd(_index, record) {
      if (!isFileSearchBound(record.bound)) return [];
      const queries = Array.isArray(record.outcome.item?.queries) ? record.outcome.item.queries : [];
      return [sseData({ object: PLAYGROUND_SOURCES_OBJECT, queries, results: sourcesOf(record.outcome.item) })];
    },
  };
}
