import "server-only";
import db from "@/lib/db/prisma";
import { containsPattern } from "@/lib/db/like";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { sectionText } from "@/lib/mcp/docs-content";
import { OPERATION_CONTEXT_CHARS, operationContext, sectionsOf } from "@/lib/mcp/docs-inventory";
import { chunkText } from "@/lib/rag/chunking";
import { buildFileIndex } from "@/lib/rag/file-index";
import { encodeTerms, queryTerms, termBag } from "@/lib/rag/lexical";
import { scoreFiles } from "@/lib/rag/rank";
import { encodeVector } from "@/lib/rag/vectors";
import type { McpDocsFetched, McpDocsPage } from "@/types/mcp";
import type { McpDocsChunkDraft, McpDocsHit, McpDocsLibrary, McpDocsPageEntry, McpDocsPageSlice, McpOperation } from "@/types/mcp-build";
import type { FileIndex, IndexedFile, RankingOptions } from "@/types/rag";

export const DOCS_CHUNK_TOKENS = 500;
export const DOCS_CHUNK_OVERLAP = 80;
export const SEARCH_LIMIT = 8;
export const LIST_LIMIT = 200;
export const HIT_CHARS = 1_600;

const INDEX_PAGE_BATCH = 25;
const EMBED_BATCH = 64;
const EMBED_BATCH_CHARS = 200_000;
const INSERT_BATCH = 200;
const CACHE_CRAWLS = 4;
const CACHE_KEY = Symbol.for("llmhub.mcp.docs-index-cache");

export type Embed = (texts: string[]) => Promise<Float32Array[]>;

type ChunkRow = { id: string; pageId: string; section: string; text: string; embedding: Uint8Array | null; terms: Uint8Array };

type SearchIndex = {
  stamp: string;
  dims: number;
  file: IndexedFile;
  pageOf: string[];
  sectionOf: string[];
  textOf: string[] | null;
};

type PageRef = { url: string; title: string };

const LEXICAL: RankingOptions = { ranker: "auto", scoreThreshold: 0, embeddingWeight: 0, textWeight: 1 };
const HYBRID: RankingOptions = { ranker: "auto", scoreThreshold: 0, embeddingWeight: 0.6, textWeight: 0.4 };

export function chunkDocsPage(page: Pick<McpDocsPage, "title" | "text">): McpDocsChunkDraft[] {
  const chunks: McpDocsChunkDraft[] = [];
  for (const section of sectionsOf(page.text, page.title)) {
    const body = page.text.slice(section.start, section.end);
    for (const piece of chunkText(body, { maxTokens: DOCS_CHUNK_TOKENS, overlapTokens: DOCS_CHUNK_OVERLAP })) {
      chunks.push({ ord: chunks.length, section: section.heading, text: piece.text, tokens: piece.tokens });
    }
  }
  return chunks;
}

function searchIndexOf(stamp: string, rows: ChunkRow[], keepText: boolean): SearchIndex {
  const dims = rows.find((row) => row.embedding?.byteLength)?.embedding?.byteLength ?? 0;
  const index: FileIndex = buildFileIndex(
    rows.map((row, position) => ({ id: row.id, position, embedding: row.embedding ?? new Uint8Array(), terms: row.terms })),
    dims / 4,
    0,
  );
  return {
    stamp,
    dims: dims / 4,
    file: { fileId: stamp, filename: "", attributes: {}, index },
    pageOf: rows.map((row) => row.pageId),
    sectionOf: rows.map((row) => row.section),
    textOf: keepText ? rows.map((row) => row.text) : null,
  };
}

export function rankDocs(index: SearchIndex, query: string, vector: Float32Array | null, limit: number): { slot: number; score: number }[] {
  const terms = queryTerms([query]);
  const usable = vector && index.dims > 0 && vector.length === index.dims ? vector : new Float32Array(index.dims);
  const ranking = vector && index.dims > 0 ? HYBRID : LEXICAL;
  return scoreFiles([index.file], usable, terms, ranking)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ slot, score }) => ({ slot, score }));
}

function clipHit(text: string): string {
  return text.length > HIT_CHARS ? `${text.slice(0, HIT_CHARS)}…` : text;
}

function urlVariants(raw: string): string[] {
  const value = raw.trim();
  if (!URL.canParse(value)) return [value];
  const url = new URL(value);
  url.hash = "";
  const key = url.href;
  return [value, key, key.endsWith("/") ? key.slice(0, -1) : `${key}/`];
}

function listed(pages: McpDocsPageEntry[], filter: string, cursor: number, limit: number): McpDocsPageSlice {
  const needle = filter.trim().toLowerCase();
  const matches = needle ? pages.filter((page) => page.url.toLowerCase().includes(needle) || page.title.toLowerCase().includes(needle)) : pages;
  const start = Math.max(0, cursor);
  const slice = matches.slice(start, start + limit);
  return { pages: slice, total: matches.length, next: start + slice.length < matches.length ? start + slice.length : null };
}

export function memoryDocsLibrary(pages: McpDocsPage[], fetchPage: McpDocsLibrary["fetch"] = null): McpDocsLibrary {
  const byUrl = new Map<string, McpDocsPage>();
  for (const page of pages) if (page.url && !byUrl.has(page.url)) byUrl.set(page.url, page);
  let index: SearchIndex | null = null;
  const build = () => {
    const rows: ChunkRow[] = [];
    pages.forEach((page, at) => {
      for (const chunk of chunkDocsPage(page)) {
        rows.push({
          id: `${at}:${chunk.ord}`,
          pageId: String(at),
          section: chunk.section,
          text: chunk.text,
          embedding: null,
          terms: encodeTerms(termBag(`${page.title}\n${chunk.section}\n${chunk.text}`)),
        });
      }
    });
    return searchIndexOf("memory", rows, true);
  };
  const entry = (page: McpDocsPage): McpDocsPageEntry => ({ url: page.url, title: page.title, kind: "page", chars: page.text.length });
  return {
    pageCount: byUrl.size,
    async search(query, limit) {
      index ??= build();
      return rankDocs(index, query, null, limit).map(({ slot, score }) => {
        const page = pages[Number(index!.pageOf[slot])]!;
        return { url: page.url, title: page.title, section: index!.sectionOf[slot]!, text: clipHit(index!.textOf![slot]!), score };
      });
    },
    async list(filter, cursor, limit) {
      return listed([...byUrl.values()].map(entry), filter, cursor, limit);
    },
    async read(url) {
      for (const key of urlVariants(url)) {
        const page = byUrl.get(key);
        if (page) return page;
      }
      return null;
    },
    fetch: fetchPage
      ? async (url: string): Promise<McpDocsFetched> => {
          const fetched = await fetchPage(url);
          if ("page" in fetched && fetched.page.url && !byUrl.has(fetched.page.url)) {
            byUrl.set(fetched.page.url, fetched.page);
            pages.push(fetched.page);
            index = null;
          }
          return fetched;
        }
      : null,
  };
}

async function embedAll(embed: Embed | null, texts: string[]): Promise<(Float32Array | null)[]> {
  if (!embed || !texts.length) return texts.map(() => null);
  const out: (Float32Array | null)[] = [];
  let batch: string[] = [];
  let chars = 0;
  const flush = async () => {
    if (!batch.length) return;
    try {
      out.push(...(await embed(batch)));
    } catch (err) {
      logger.warn("mcp.docs_embed_failed", errorFields(err));
      out.push(...batch.map(() => null));
    }
    batch = [];
    chars = 0;
  };
  for (const text of texts) {
    if (batch.length >= EMBED_BATCH || chars + text.length > EMBED_BATCH_CHARS) await flush();
    batch.push(text);
    chars += text.length;
  }
  await flush();
  return out;
}

export type IndexProgress = { pages: number; indexed: number; chunks: number };

export async function indexCrawlPages(
  crawlId: string,
  options: { embed: Embed | null; onProgress?: (progress: IndexProgress) => Promise<boolean> },
): Promise<IndexProgress> {
  const rows = await db.orm.public.McpDocsPage.where({ crawlId, status: "indexed" }).select("id", "contentHash", "chunkedHash").all();
  const stale = rows.filter((row) => !row.chunkedHash || row.chunkedHash !== row.contentHash);
  const progress: IndexProgress = { pages: rows.length, indexed: rows.length - stale.length, chunks: 0 };
  for (let at = 0; at < stale.length; at += INDEX_PAGE_BATCH) {
    const ids = stale.slice(at, at + INDEX_PAGE_BATCH).map((row) => row.id);
    const pages = await db.orm.public.McpDocsPage.where((page) => page.id.in(ids))
      .select("id", "title", "text", "contentHash")
      .all();
    const drafts = pages.flatMap((page) => chunkDocsPage(page).map((chunk) => ({ page, chunk })));
    const vectors = await embedAll(
      options.embed,
      drafts.map(({ page, chunk }) => `${page.title}\n${chunk.section}\n${chunk.text}`),
    );
    await db.transaction(async (tx) => {
      await tx.orm.public.McpDocsChunk.where((chunk) => chunk.pageId.in(ids)).deleteAndCount();
      for (let start = 0; start < drafts.length; start += INSERT_BATCH) {
        await tx.orm.public.McpDocsChunk.createAndCount(
          drafts.slice(start, start + INSERT_BATCH).map(({ page, chunk }, offset) => {
            const vector = vectors[start + offset];
            return {
              crawlId,
              pageId: page.id,
              ord: chunk.ord,
              section: chunk.section,
              text: chunk.text,
              tokens: chunk.tokens,
              terms: new Uint8Array(encodeTerms(termBag(`${page.title}\n${chunk.section}\n${chunk.text}`))),
              embedding: vector ? new Uint8Array(encodeVector(vector)) : null,
            };
          }),
        );
      }
      for (const page of pages) {
        await tx.orm.public.McpDocsPage.where({ id: page.id }).updateAndCount({ chunkedHash: page.contentHash || "indexed" });
      }
    });
    progress.indexed += pages.length;
    progress.chunks += drafts.length;
    if (options.onProgress && !(await options.onProgress(progress))) break;
  }
  forgetCrawlIndex(crawlId);
  return progress;
}

type CacheState = Map<string, SearchIndex>;

function cache(): CacheState {
  const g = globalThis as unknown as Record<symbol, CacheState>;
  g[CACHE_KEY] ??= new Map();
  return g[CACHE_KEY];
}

export function forgetCrawlIndex(crawlId: string): void {
  cache().delete(crawlId);
}

async function crawlIndex(crawlId: string): Promise<SearchIndex> {
  const { count } = await db.orm.public.McpDocsChunk.where({ crawlId }).aggregate((aggregate) => ({ count: aggregate.count() }));
  const stamp = `${crawlId}:${count}`;
  const known = cache().get(crawlId);
  if (known?.stamp === stamp) {
    cache().delete(crawlId);
    cache().set(crawlId, known);
    return known;
  }
  const rows = await db.orm.public.McpDocsChunk.where({ crawlId })
    .orderBy([(chunk) => chunk.pageId.asc(), (chunk) => chunk.ord.asc()])
    .select("id", "pageId", "section", "embedding", "terms")
    .all();
  const index = searchIndexOf(
    stamp,
    rows.map((row) => ({ ...row, text: "" })),
    false,
  );
  cache().set(crawlId, index);
  while (cache().size > CACHE_CRAWLS) cache().delete(cache().keys().next().value!);
  return index;
}

async function pageRefs(ids: string[]): Promise<Map<string, PageRef>> {
  if (!ids.length) return new Map();
  const rows = await db.orm.public.McpDocsPage.where((page) => page.id.in([...new Set(ids)]))
    .select("id", "url", "title")
    .all();
  return new Map(rows.map((row) => [row.id, { url: row.url, title: row.title }]));
}

export async function searchCrawl(crawlId: string, query: string, limit: number, embed: Embed | null): Promise<McpDocsHit[]> {
  const index = await crawlIndex(crawlId);
  if (!index.file.index.ids.length) return [];
  let vector: Float32Array | null = null;
  if (embed && index.dims > 0) {
    try {
      vector = (await embed([query]))[0] ?? null;
    } catch (err) {
      logger.warn("mcp.docs_query_embed_failed", errorFields(err));
    }
  }
  const ranked = rankDocs(index, query, vector, limit);
  const ids = ranked.map(({ slot }) => index.file.index.ids[slot]!);
  const texts = new Map(
    (
      await db.orm.public.McpDocsChunk.where((chunk) => chunk.id.in(ids))
        .select("id", "text")
        .all()
    ).map((row) => [row.id, row.text]),
  );
  const refs = await pageRefs(ranked.map(({ slot }) => index.pageOf[slot]!));
  return ranked.flatMap(({ slot, score }) => {
    const ref = refs.get(index.pageOf[slot]!);
    const text = texts.get(index.file.index.ids[slot]!);
    return ref && text !== undefined ? [{ url: ref.url, title: ref.title, section: index.sectionOf[slot]!, text: clipHit(text), score }] : [];
  });
}

export async function readCrawlText(crawlId: string, url: string): Promise<McpDocsPage | null> {
  for (const key of urlVariants(url)) {
    const page = await db.orm.public.McpDocsPage.where({ crawlId, url: key, status: "indexed" }).select("url", "title", "text").first();
    if (page) return page;
  }
  return null;
}

export async function listCrawlEntries(crawlId: string, filter: string, cursor: number, limit: number): Promise<McpDocsPageSlice> {
  const needle = filter.trim();
  const base = db.orm.public.McpDocsPage.where({ crawlId, status: "indexed" });
  const scoped = needle
    ? base.where((page, { fns }) => fns.or(page.url.ilike(containsPattern(needle)), page.title.ilike(containsPattern(needle))))
    : base;
  const { count } = await scoped.aggregate((aggregate) => ({ count: aggregate.count() }));
  const rows = await scoped
    .orderBy((page) => page.url.asc())
    .offset(Math.max(0, cursor))
    .limit(limit)
    .select("url", "title", "kind", "bytes")
    .all();
  const next = Math.max(0, cursor) + rows.length;
  return {
    pages: rows.map((row) => ({ url: row.url, title: row.title, kind: row.kind, chars: row.bytes })),
    total: count,
    next: next < count ? next : null,
  };
}

export async function crawlDocsLibrary(crawlId: string, embed: Embed | null): Promise<McpDocsLibrary> {
  const { count } = await db.orm.public.McpDocsPage.where({ crawlId, status: "indexed" }).aggregate((aggregate) => ({
    count: aggregate.count(),
  }));
  return {
    pageCount: count,
    search: (query, limit) => searchCrawl(crawlId, query, limit, embed),
    list: (filter, cursor, limit) => listCrawlEntries(crawlId, filter, cursor, limit),
    read: (url) => readCrawlText(crawlId, url),
    fetch: null,
  };
}

const CONTEXT_PAGES = 24;
const CONTEXT_SOURCES = 2;
const CONTEXT_SEARCH = 3;

export function operationContextReader(library: McpDocsLibrary, operations: McpOperation[]): (operation: McpOperation) => Promise<string> {
  const offsets = new Map<string, number[]>();
  for (const operation of operations) {
    for (const source of operation.sources) {
      if (source.offset >= 0) offsets.set(source.url, [...(offsets.get(source.url) ?? []), source.offset]);
    }
  }
  const pages = new Map<string, Promise<McpDocsPage | null>>();
  const pageOf = (url: string) => {
    const known = pages.get(url);
    if (known) return known;
    const loading = library.read(url).catch(() => null);
    pages.set(url, loading);
    while (pages.size > CONTEXT_PAGES) pages.delete(pages.keys().next().value!);
    return loading;
  };
  return async (operation) => {
    const parts: string[] = [];
    for (const source of operation.sources.filter((entry) => entry.origin !== "spec").slice(0, CONTEXT_SOURCES)) {
      const page = await pageOf(source.url);
      if (!page) continue;
      const section = source.anchor ? sectionText(page.text, source.anchor) : null;
      const others = (offsets.get(source.url) ?? []).filter((offset) => offset !== source.offset);
      const text = section ?? operationContext(page.text, source.offset, others);
      if (text && !parts.includes(text)) parts.push(text);
    }
    if (!parts.length) {
      const hits = await library.search(`${operation.method} ${operation.path} ${operation.title}`, CONTEXT_SEARCH);
      parts.push(...hits.map((hit) => `From ${hit.url}${hit.section ? ` (${hit.section})` : ""}:\n${hit.text}`));
    }
    return parts.join("\n\n").slice(0, OPERATION_CONTEXT_CHARS);
  };
}
