import "server-only";
import db from "@/lib/db/prisma";
import { requireKnowledge } from "@/lib/rag/access";
import { patternVerdict, urlFilter } from "@/lib/rag/crawl/patterns";
import { visibleStore } from "@/lib/rag/console";
import { connectionForStore } from "@/lib/rag/sync/connections";
import type { CrawlPattern, CrawlPatternVerdict, CrawlUrlVerdict } from "@/types/knowledge-crawl";

export async function assertSourceOfStore(storeId: string, sourceId: string, kind?: "crawl" | "sync"): Promise<void> {
  const session = await requireKnowledge("manage");
  await visibleStore(session, storeId);
  const row = await db.orm.public.KnowledgeSource.where({ id: sourceId }).select("storeId", "kind").first();
  if (!row || row.storeId !== storeId || (kind && row.kind !== kind)) throw new Error("SOURCE_NOT_FOUND");
}

export async function assertConnectionOfStore(storeId: string, connectionId: string): Promise<void> {
  const session = await requireKnowledge("manage");
  const store = await visibleStore(session, storeId);
  await connectionForStore(session, connectionId, store.orgId);
}

export type CrawlPatternCheck = {
  include: CrawlPatternVerdict[];
  exclude: CrawlPatternVerdict[];
  url: CrawlUrlVerdict | null;
};

export async function checkCrawlPatterns(input: { include: CrawlPattern[]; exclude: CrawlPattern[]; url?: string }): Promise<CrawlPatternCheck> {
  await requireKnowledge("manage");
  const include = input.include.map(patternVerdict);
  const exclude = input.exclude.map(patternVerdict);
  const valid = [...include, ...exclude].every((verdict) => verdict.ok);
  const url = input.url !== undefined && valid ? urlFilter(input.include, input.exclude)(input.url) : null;
  return { include, exclude, url };
}

export function storeIdList(raw: string): string[] {
  return raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}
