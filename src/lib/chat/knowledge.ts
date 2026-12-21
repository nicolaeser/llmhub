import "server-only";
import db from "@/lib/db/prisma";
import { companyOf } from "@/lib/auth/scope";
import { companyEnabled, companyPolicy, knowledgeSettings, sessionKnowledgeAccess } from "@/lib/rag/access";
import { MAX_PLAYGROUND_KNOWLEDGE_BASES, playgroundSearchStores, seesKnowledge } from "@/lib/rag/playground-knowledge";
import { storeUsage } from "@/lib/rag/stores";
import type { AuthenticatedSession } from "@/types/auth";
import type { ChatKnowledge } from "@/types/chat";
import type { SearchableStore } from "@/types/rag";

export type ChatSearchStore = { store: SearchableStore; name: string };

type StoreRow = { id: string; name: string; orgId: string | null };

async function knowledgeUsable(session: AuthenticatedSession): Promise<boolean> {
  return seesKnowledge(session) && (await sessionKnowledgeAccess(session)).enabled;
}

async function enabledOrgs(rows: readonly StoreRow[]): Promise<Set<string | null>> {
  const orgs = [...new Set(rows.map((row) => row.orgId))];
  const settings = await knowledgeSettings();
  const enabled = new Set<string | null>();
  for (const orgId of orgs) {
    if (!orgId || companyEnabled(settings, await companyPolicy(orgId))) enabled.add(orgId);
  }
  return enabled;
}

async function visibleStores(session: AuthenticatedSession, ids?: readonly string[]): Promise<StoreRow[]> {
  const company = companyOf(session);
  const now = new Date();
  let query = db.orm.public.VectorStore.where((store, { fns }) => fns.or(store.expiresAt.isNull(), store.expiresAt.gt(now)));
  if (company) query = query.where({ orgId: company });
  if (ids) query = query.where((store) => store.id.in([...new Set(ids)]));
  const rows = await query
    .select("id", "name", "orgId")
    .orderBy([(store) => store.name.asc(), (store) => store.id.asc()])
    .limit(MAX_PLAYGROUND_KNOWLEDGE_BASES)
    .all();
  const enabled = await enabledOrgs(rows);
  return rows.filter((row) => enabled.has(row.orgId));
}

export async function chatKnowledgeList(session: AuthenticatedSession): Promise<ChatKnowledge[]> {
  if (!(await knowledgeUsable(session))) return [];
  const rows = await visibleStores(session);
  const usage = await storeUsage(rows.map((row) => row.id));
  return rows.map((row) => ({ id: row.id, name: row.name, documents: usage.get(row.id)?.counts.completed ?? 0 }));
}

export async function chatKnowledgeStores(session: AuthenticatedSession, ids: readonly string[]): Promise<ChatSearchStore[]> {
  if (!ids.length || !(await knowledgeUsable(session))) return [];
  const rows = await visibleStores(session, ids);
  if (!rows.length) return [];
  const names = new Map(rows.map((row) => [row.id, row.name]));
  const stores = await playgroundSearchStores(
    session,
    rows.map((row) => row.id),
  );
  return stores.map((store) => ({ store, name: names.get(store.id) ?? store.id }));
}
