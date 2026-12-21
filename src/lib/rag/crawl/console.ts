import "server-only";
import db from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { requireKnowledge } from "@/lib/rag/access";
import { visibleStore } from "@/lib/rag/console";
import { checkCrawlUrl, defaultCrawlDeps } from "@/lib/rag/crawl/fetch";
import { previewCrawl } from "@/lib/rag/crawl/preview";
import { createSource, sourceView, updateSource } from "@/lib/rag/sources";
import { MAX_SOURCE_NAME, createCrawlSourceSchema, crawlPreviewSchema, updateCrawlSourceSchema } from "@/schemas/knowledge-crawl";
import type { ZodType } from "zod";
import type { KnowledgeSourceView } from "@/types/knowledge";
import type { CrawlConfig, CrawlPreview } from "@/types/knowledge-crawl";

function parseInput<T>(schema: ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const urlIssue = parsed.error.issues.find((issue) => issue.message === "CRAWL_URL_INVALID");
    throw new Error(urlIssue ? "CRAWL_URL_INVALID" : "VALIDATION");
  }
  return parsed.data;
}

function assertCrawlUrl(url: string): void {
  const verdict = checkCrawlUrl(url);
  if (!verdict.ok) throw new Error(verdict.code);
}

export function defaultSourceName(config: Pick<CrawlConfig, "url">): string {
  const url = new URL(config.url);
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.hostname.replace(/^www\./, "")}${path}`.slice(0, MAX_SOURCE_NAME);
}

function auditShape(source: {
  name: string;
  config: CrawlConfig;
  schedule: string;
  autoRemove: boolean;
  autoDiscover: boolean;
  folderId: string | null;
}) {
  return {
    name: source.name,
    folderId: source.folderId,
    mode: source.config.mode,
    url: source.config.url,
    maxUrls: source.config.maxUrls,
    maxDepth: source.config.maxDepth,
    include: source.config.include.length,
    exclude: source.config.exclude.length,
    respectRobots: source.config.respectRobots,
    includeSubdomains: source.config.includeSubdomains,
    schedule: source.schedule,
    autoRemove: source.autoRemove,
    autoDiscover: source.autoDiscover,
  };
}

export async function createCrawlSource(raw: unknown): Promise<KnowledgeSourceView> {
  const session = await requireKnowledge("manage");
  const input = parseInput(createCrawlSourceSchema, raw);
  const store = await visibleStore(session, input.storeId);
  assertCrawlUrl(input.config.url);
  const name = input.name || defaultSourceName(input.config);
  const row = await createSource({
    storeId: store.id,
    folderId: input.folderId,
    connectionId: null,
    kind: "crawl",
    name,
    config: input.config,
    schedule: input.schedule,
    autoRemove: input.autoRemove,
    autoDiscover: input.autoDiscover,
    createdBy: session.user.id,
    runNow: true,
  });
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_source.create",
    objectType: "knowledge_source",
    objectId: row.id,
    after: { storeId: store.id, kind: "crawl", ...auditShape({ ...input, name }) },
  });
  return sourceView(row.id);
}

export async function updateCrawlSource(raw: unknown): Promise<KnowledgeSourceView> {
  const session = await requireKnowledge("manage");
  const input = parseInput(updateCrawlSourceSchema, raw);
  const row = await db.orm.public.KnowledgeSource.where({ id: input.id }).first();
  if (!row || row.kind !== "crawl") throw new Error("NOT_FOUND");
  await visibleStore(session, row.storeId);
  assertCrawlUrl(input.config.url);
  const name = input.name || defaultSourceName(input.config);
  await updateSource(row, {
    folderId: input.folderId,
    name,
    config: input.config,
    schedule: input.schedule,
    autoRemove: input.autoRemove,
    autoDiscover: input.autoDiscover,
  });
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_source.update",
    objectType: "knowledge_source",
    objectId: row.id,
    before: {
      name: row.name,
      folderId: row.folderId,
      config: row.config,
      schedule: row.schedule,
      autoRemove: row.autoRemove,
      autoDiscover: row.autoDiscover,
    },
    after: auditShape({ ...input, name }),
  });
  return sourceView(row.id);
}

export async function previewCrawlSource(raw: unknown): Promise<CrawlPreview> {
  const session = await requireKnowledge("manage");
  const input = parseInput(crawlPreviewSchema, raw);
  await visibleStore(session, input.storeId);
  assertCrawlUrl(input.url);
  return previewCrawl(input, defaultCrawlDeps());
}
