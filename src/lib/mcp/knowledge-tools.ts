import "server-only";
import type { ModelAccessor, ModelCallbackTools } from "@prisma/orm-postgres/orm-client";
import type { Contract } from "@/generated/prisma/contract";
import db from "@/lib/db/prisma";
import { allowEndpoint, withTrace } from "@/lib/gateway/access/gate";
import { assertBudget } from "@/lib/gateway/billing/billing";
import { capRequestCost } from "@/lib/gateway/billing/cost-cap";
import { asRecord } from "@/lib/gateway/core";
import { clientClosedError, GateError, isClientClosed } from "@/lib/gateway/errors";
import { parseRequest } from "@/lib/gateway/protocols/parse-request";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { LIST_DOCUMENTS_TOOL, LIST_KNOWLEDGE_BASES_TOOL, READ_DOCUMENT_TOOL, SEARCH_KNOWLEDGE_TOOL } from "@/lib/mcp/knowledge-tool-names";
import { assertKnowledgeEnabled } from "@/lib/rag/access";
import { searchableStore } from "@/lib/rag/api";
import { rankingOptions } from "@/lib/rag/rank";
import { storeOwner } from "@/lib/rag/scope";
import { searchStores } from "@/lib/rag/search";
import { storeStatus, storeUsage } from "@/lib/rag/stores";
import {
  DEFAULT_KNOWLEDGE_RESULTS,
  listDocumentsArgsSchema,
  MAX_KNOWLEDGE_LIST_DOCUMENTS,
  MAX_KNOWLEDGE_QUERIES,
  MAX_KNOWLEDGE_READ_CHUNKS,
  MAX_KNOWLEDGE_RESULTS,
  MAX_KNOWLEDGE_SERVER_STORES,
  readDocumentArgsSchema,
  searchKnowledgeArgsSchema,
} from "@/schemas/mcp";

import type { ZodType } from "zod";
import type { JsonMap, Principal } from "@/types/gateway";
import type { McpKnowledgeSpec, McpToolOutcome, McpToolSpec } from "@/types/mcp";
import type { SearchHit, VectorStoreOwner, VectorStoreRow } from "@/types/rag";

export const KNOWLEDGE_SERVER_URL = "llmhub:knowledge";
export const KNOWLEDGE_ENDPOINT = "mcp:knowledge";
export const KNOWLEDGE_TOOL_TIMEOUT_MS = 60_000;
export const MAX_KNOWLEDGE_OUTPUT_CHARS = 16_000;
export const MAX_PASSAGE_CHARS = 4_000;
export const MAX_LISTED_KNOWLEDGE_BASES = 100;
export const DEFAULT_READ_CHUNKS = 20;
export const DEFAULT_LIST_DOCUMENTS = 50;

const VECTOR_STORES_PATH = "/v1/vector_stores";
const NOT_FOUND = "Knowledge base not found.";
const HTTP_URL = /^https?:\/\//i;

type KnowledgeContext = { spec: McpKnowledgeSpec; args: JsonMap; caller: Principal; signal: AbortSignal };

type DocumentFacts = { filename: string; title: string; sourceUrl: string | null };

class ToolInputError extends Error {}

function clampResults(value: unknown): number {
  const number = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : DEFAULT_KNOWLEDGE_RESULTS;
  return Math.min(Math.max(number, 1), MAX_KNOWLEDGE_RESULTS);
}

export function knowledgeSpec(raw: unknown): McpKnowledgeSpec {
  const spec = asRecord(raw);
  const ids = Array.isArray(spec?.storeIds)
    ? [...new Set(spec.storeIds.filter((id): id is string => typeof id === "string" && id.length > 0))].slice(0, MAX_KNOWLEDGE_SERVER_STORES)
    : [];
  return {
    storeIds: spec?.storeIds === "all" ? "all" : ids,
    maxResults: clampResults(spec?.maxResults),
    allowRead: spec?.allowRead !== false,
  };
}

function schema(properties: JsonMap, required: string[]): JsonMap {
  return { type: "object", properties, required, additionalProperties: false };
}

const FILTER_SCHEMA: JsonMap = {
  type: "object",
  description:
    "Optional attribute filter in the OpenAI vector store grammar. A comparison is {type: eq|ne|gt|gte|lt|lte|in|nin, key, value}; a compound filter is {type: and|or, filters: [...]}.",
  properties: {
    type: { type: "string", enum: ["eq", "ne", "gt", "gte", "lt", "lte", "in", "nin", "and", "or"] },
    key: { type: "string", description: "Attribute name for a comparison." },
    value: { description: "Value to compare with: string, number, boolean, or a list of them for in and nin." },
    filters: { type: "array", items: { type: "object" }, description: "Nested filters for and and or." },
  },
  required: ["type"],
};

function searchTool(spec: McpKnowledgeSpec): McpToolSpec {
  return {
    name: SEARCH_KNOWLEDGE_TOOL,
    title: "Search knowledge",
    description:
      "Searches the company's knowledge bases and returns the most relevant passages with their source. Use it before answering questions about internal documents, policies, products, or anything the knowledge bases may cover. Cite the title or source url of the passages you use.",
    inputSchema: schema(
      {
        query: { type: "string", description: "A short, self-contained search query with the key terms." },
        queries: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: MAX_KNOWLEDGE_QUERIES,
          description: "Several phrasings of the question, searched together. Use instead of query.",
        },
        knowledge_base_ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional knowledge base ids from list_knowledge_bases to search. Defaults to all available ones.",
        },
        max_results: {
          type: "integer",
          minimum: 1,
          maximum: spec.maxResults,
          description: `Number of passages to return, at most ${spec.maxResults}. Defaults to ${spec.maxResults}.`,
        },
        filters: FILTER_SCHEMA,
      },
      [],
    ),
    action: "read",
  };
}

const LIST_BASES_TOOL: McpToolSpec = {
  name: LIST_KNOWLEDGE_BASES_TOOL,
  title: "List knowledge bases",
  description: "Lists the knowledge bases you can search, with their id, name, description, and number of documents.",
  inputSchema: schema({}, []),
  action: "read",
};

const READ_TOOL: McpToolSpec = {
  name: READ_DOCUMENT_TOOL,
  title: "Read document",
  description:
    "Reads a document from a knowledge base in order, chunk by chunk. Use it when a search passage is not enough and you need the surrounding text. Neighboring chunks overlap slightly. Continue with next_offset while more text is available.",
  inputSchema: schema(
    {
      knowledge_base_id: { type: "string", description: "Knowledge base id, as returned by search_knowledge." },
      document_id: { type: "string", description: "Document id, as returned by search_knowledge or list_documents." },
      offset: { type: "integer", minimum: 0, description: "Index of the first chunk to read. Defaults to 0." },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_KNOWLEDGE_READ_CHUNKS,
        description: `Number of chunks to read, at most ${MAX_KNOWLEDGE_READ_CHUNKS}. Defaults to ${DEFAULT_READ_CHUNKS}.`,
      },
    },
    ["knowledge_base_id", "document_id"],
  ),
  action: "read",
};

const LIST_DOCS_TOOL: McpToolSpec = {
  name: LIST_DOCUMENTS_TOOL,
  title: "List documents",
  description: "Lists the documents in one knowledge base, page by page, with their id, title, and source.",
  inputSchema: schema(
    {
      knowledge_base_id: { type: "string", description: "Knowledge base id from list_knowledge_bases." },
      offset: { type: "integer", minimum: 0, description: "Number of documents to skip. Defaults to 0." },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_KNOWLEDGE_LIST_DOCUMENTS,
        description: `Documents per page, at most ${MAX_KNOWLEDGE_LIST_DOCUMENTS}. Defaults to ${DEFAULT_LIST_DOCUMENTS}.`,
      },
    },
    ["knowledge_base_id"],
  ),
  action: "read",
};

export function knowledgeToolSpecs(spec: McpKnowledgeSpec): McpToolSpec[] {
  return [searchTool(spec), LIST_BASES_TOOL, ...(spec.allowRead ? [READ_TOOL, LIST_DOCS_TOOL] : [])];
}

function success(text: string, structured: JsonMap): McpToolOutcome {
  return { text, isError: false, structured };
}

function failure(message: string): McpToolOutcome {
  return { text: message, isError: true };
}

function parsed<T>(schemaOf: ZodType<T>, args: JsonMap): T {
  const result = parseRequest(schemaOf, args);
  if (!result.ok) throw new ToolInputError(`Invalid arguments${result.param ? ` (${result.param})` : ""}: ${result.message}`);
  return result.data;
}

type StoreFields = ModelAccessor<Contract, "VectorStore", "public">;
type StoreTools = ModelCallbackTools<Contract, "VectorStore", "public">;
type StoreFilter = (store: StoreFields, tools: StoreTools) => ReturnType<StoreTools["fns"]["and"]>;

function orgIs(store: StoreFields, orgId: string | null) {
  return orgId === null ? store.orgId.isNull() : store.orgId.eq(orgId);
}

function ownedBy(owner: VectorStoreOwner): StoreFilter {
  return (store, { fns }) => {
    if (owner.projectId) return fns.and(orgIs(store, owner.orgId), store.projectId.eq(owner.projectId));
    if (owner.memberId) return fns.and(orgIs(store, owner.orgId), store.memberId.eq(owner.memberId));
    return fns.and(
      orgIs(store, owner.orgId),
      owner.userId === null ? store.userId.isNull() : store.userId.eq(owner.userId),
      store.projectId.isNull(),
      store.memberId.isNull(),
    );
  };
}

function sharedIn(orgId: string): StoreFilter {
  return (store, { fns }) => fns.and(store.orgId.eq(orgId), store.projectId.isNull(), store.memberId.isNull(), store.userId.isNull());
}

function principalStores(principal: Principal): StoreFilter | null {
  let owner: VectorStoreOwner;
  try {
    owner = storeOwner(principal);
  } catch (err) {
    if (!(err instanceof GateError)) throw err;
    return principal.orgId ? sharedIn(principal.orgId) : null;
  }
  const own = ownedBy(owner);
  const orgId = principal.orgId;
  if (!orgId) return own;
  return (store, tools) => tools.fns.or(own(store, tools), sharedIn(orgId)(store, tools));
}

export async function knowledgeStoresFor(
  spec: McpKnowledgeSpec,
  principal: Principal,
  requested: readonly string[] = [],
  now = new Date(),
): Promise<VectorStoreRow[]> {
  const readable = principalStores(principal);
  if (!readable) return [];
  if (spec.storeIds !== "all" && !spec.storeIds.length) return [];
  const chosen = spec.storeIds;
  const rows = await db.orm.public.VectorStore.where(readable)
    .where((store, { fns }) =>
      fns.and(
        fns.or(store.expiresAt.isNull(), store.expiresAt.gt(now)),
        ...(chosen !== "all" ? [store.id.in(chosen)] : []),
        ...(requested.length ? [store.id.in([...requested])] : []),
      ),
    )
    .orderBy([(store) => store.name.asc(), (store) => store.id.asc()])
    .limit(MAX_LISTED_KNOWLEDGE_BASES)
    .all();
  const company = principal.orgId || null;
  return rows.filter((row) => (row.orgId ?? null) === company);
}

function attribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/\n/g, " ");
}

function clipped(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function sourceUrlOf(origin: string, externalId: string): string | null {
  return origin === "url" && HTTP_URL.test(externalId) ? externalId : null;
}

async function documentFacts(hits: { storeId: string; fileId: string }[]): Promise<Map<string, DocumentFacts>> {
  if (!hits.length) return new Map();
  const rows = await db.orm.public.VectorStoreFile.where((file, { fns }) =>
    fns.or(...hits.map((hit) => fns.and(file.storeId.eq(hit.storeId), file.fileId.eq(hit.fileId)))),
  )
    .select("storeId", "fileId", "filename", "title", "origin", "externalId")
    .all();
  return new Map(
    rows.map((row) => [
      `${row.storeId}\u0000${row.fileId}`,
      { filename: row.filename, title: row.title, sourceUrl: sourceUrlOf(row.origin, row.externalId) },
    ]),
  );
}

async function billedPrincipal(caller: Principal): Promise<Principal> {
  const principal: Principal = { ...withTrace(caller, KNOWLEDGE_ENDPOINT), pool: "api" };
  const maxCost = caller.trace?.costCap?.budget === null ? caller.trace.costCap.limit : null;
  capRequestCost(principal, await assertBudget(principal), maxCost);
  return principal;
}

function passageOf(hit: SearchHit, stores: Map<string, VectorStoreRow>, facts: Map<string, DocumentFacts>): JsonMap {
  const fact = facts.get(`${hit.storeId}\u0000${hit.fileId}`);
  return {
    knowledge_base_id: hit.storeId,
    knowledge_base_name: stores.get(hit.storeId)?.name ?? "",
    document_id: hit.fileId,
    filename: fact?.filename ?? hit.filename,
    title: fact?.title || fact?.filename || hit.filename,
    source_url: fact?.sourceUrl ?? null,
    score: Math.round(hit.score * 1000) / 1000,
    text: clipped(hit.text, MAX_PASSAGE_CHARS),
  };
}

function passageText(passage: JsonMap, index: number): string {
  const source = typeof passage.source_url === "string" ? ` source="${attribute(passage.source_url)}"` : "";
  return [
    `<result index="${index + 1}" knowledge_base="${attribute(String(passage.knowledge_base_name))}" knowledge_base_id="${attribute(String(passage.knowledge_base_id))}" document_id="${attribute(String(passage.document_id))}" title="${attribute(String(passage.title))}"${source} score="${Number(passage.score).toFixed(3)}">`,
    String(passage.text),
    "</result>",
  ].join("\n");
}

export function searchOutput(passages: JsonMap[], queries: string[]): McpToolOutcome {
  if (!passages.length) return success("No matching passages were found in the knowledge bases.", { queries, results: [] });
  const blocks: string[] = [];
  const kept: JsonMap[] = [];
  let size = 0;
  for (const passage of passages) {
    const block = passageText(passage, kept.length);
    if (kept.length && size + block.length > MAX_KNOWLEDGE_OUTPUT_CHARS) break;
    blocks.push(block);
    kept.push(passage);
    size += block.length + 2;
  }
  const omitted = passages.length - kept.length;
  if (omitted) blocks.push(`${omitted} more passages were left out to keep the result short. Narrow the query to see them.`);
  return success(blocks.join("\n\n"), { queries, results: kept });
}

async function searchKnowledge(ctx: KnowledgeContext): Promise<McpToolOutcome> {
  const args = parsed(searchKnowledgeArgsSchema, ctx.args);
  const requested = [...new Set(args.knowledge_base_ids ?? [])];
  const stores = await knowledgeStoresFor(ctx.spec, ctx.caller, requested);
  if (requested.length) {
    const found = new Set(stores.map((store) => store.id));
    const missing = requested.filter((id) => !found.has(id));
    if (missing.length)
      return failure(`${NOT_FOUND} Unknown ids: ${missing.join(", ")}. Call ${LIST_KNOWLEDGE_BASES_TOOL} for the available ones.`);
  }
  if (!stores.length) return failure("No knowledge base is available to you through this server.");
  const queries = (args.queries ?? [args.query ?? ""]).filter(Boolean);
  const principal = await billedPrincipal(ctx.caller);
  if (ctx.signal.aborted) throw clientClosedError();
  const hits = await searchStores({
    principal,
    endpoint: KNOWLEDGE_ENDPOINT,
    stores: stores.map(searchableStore),
    request: {
      queries,
      filters: args.filters ?? null,
      maxResults: Math.min(args.max_results ?? ctx.spec.maxResults, ctx.spec.maxResults),
      ranking: rankingOptions(null),
      rerankModel: null,
    },
  });
  const byId = new Map(stores.map((store) => [store.id, store]));
  const facts = await documentFacts(hits);
  return searchOutput(
    hits.map((hit) => passageOf(hit, byId, facts)),
    queries,
  );
}

async function listKnowledgeBases(ctx: KnowledgeContext): Promise<McpToolOutcome> {
  const stores = await knowledgeStoresFor(ctx.spec, ctx.caller);
  if (!stores.length) return success("No knowledge base is available to you through this server.", { knowledge_bases: [] });
  const usage = await storeUsage(stores.map((store) => store.id));
  const bases = stores.map((store) => {
    const counts = usage.get(store.id)?.counts;
    return {
      id: store.id,
      name: store.name,
      description: clipped(store.description, 500),
      documents: counts?.completed ?? 0,
      status: counts ? storeStatus(store, counts) : "completed",
    };
  });
  const text = bases
    .map(
      (base) =>
        `- ${base.name || base.id} (id ${base.id}, ${base.documents} documents, ${base.status})${base.description ? `: ${base.description}` : ""}`,
    )
    .join("\n");
  return success(text, { knowledge_bases: bases });
}

async function boundStore(ctx: KnowledgeContext, id: string): Promise<VectorStoreRow> {
  const [store] = await knowledgeStoresFor(ctx.spec, ctx.caller, [id]);
  if (!store) throw new ToolInputError(`${NOT_FOUND} Call ${LIST_KNOWLEDGE_BASES_TOOL} for the available ones.`);
  return store;
}

async function readDocument(ctx: KnowledgeContext): Promise<McpToolOutcome> {
  const args = parsed(readDocumentArgsSchema, ctx.args);
  const store = await boundStore(ctx, args.knowledge_base_id);
  const file = await db.orm.public.VectorStoreFile.where({ storeId: store.id, fileId: args.document_id })
    .select("fileId", "filename", "title", "origin", "externalId", "chunkCount", "status")
    .first();
  if (!file) return failure("Document not found in this knowledge base.");
  if (file.status !== "completed") return failure(`This document is not readable yet (status ${file.status}).`);
  const offset = args.offset ?? 0;
  const limit = args.limit ?? DEFAULT_READ_CHUNKS;
  const chunks = await db.orm.public.VectorChunk.where({ storeId: store.id, fileId: file.fileId })
    .orderBy((chunk) => chunk.position.asc())
    .offset(offset)
    .limit(limit + 1)
    .select("text")
    .all();
  const parts: string[] = [];
  let size = 0;
  for (const chunk of chunks.slice(0, limit)) {
    if (parts.length && size + chunk.text.length > MAX_KNOWLEDGE_OUTPUT_CHARS) break;
    const text = clipped(chunk.text, MAX_KNOWLEDGE_OUTPUT_CHARS);
    parts.push(text);
    size += text.length + 2;
  }
  const nextOffset = parts.length < chunks.length ? offset + parts.length : null;
  const title = file.title || file.filename;
  const sourceUrl = sourceUrlOf(file.origin, file.externalId);
  const header = parts.length
    ? `Document "${title}" (document_id ${file.fileId}, knowledge base ${store.name || store.id}), chunks ${offset + 1}-${offset + parts.length} of ${file.chunkCount}${sourceUrl ? `, source ${sourceUrl}` : ""}.`
    : `Document "${title}" has no chunks at offset ${offset}; it has ${file.chunkCount} chunks.`;
  const footer = nextOffset === null ? "End of document." : `More text follows: call ${READ_DOCUMENT_TOOL} again with offset ${nextOffset}.`;
  return success([header, ...parts, footer].join("\n\n"), {
    knowledge_base_id: store.id,
    document_id: file.fileId,
    filename: file.filename,
    title,
    source_url: sourceUrl,
    offset,
    returned: parts.length,
    total_chunks: file.chunkCount,
    next_offset: nextOffset,
    text: parts.join("\n\n"),
  });
}

async function listDocuments(ctx: KnowledgeContext): Promise<McpToolOutcome> {
  const args = parsed(listDocumentsArgsSchema, ctx.args);
  const store = await boundStore(ctx, args.knowledge_base_id);
  const offset = args.offset ?? 0;
  const limit = args.limit ?? DEFAULT_LIST_DOCUMENTS;
  const rows = await db.orm.public.VectorStoreFile.where({ storeId: store.id })
    .orderBy([(file) => file.createdAt.asc(), (file) => file.fileId.asc()])
    .offset(offset)
    .limit(limit + 1)
    .select("fileId", "filename", "title", "origin", "externalId", "status", "updatedAt")
    .all();

  const documents = rows.slice(0, limit).map((row) => ({
    id: row.fileId,
    filename: row.filename,
    title: row.title || row.filename,
    source_url: sourceUrlOf(row.origin, row.externalId),
    status: row.status,
    updated_at: row.updatedAt.toISOString(),
  }));
  const nextOffset = rows.length > limit ? offset + limit : null;
  const lines = documents.map(
    (doc) => `- ${clipped(doc.title, 200)} (document_id ${doc.id}, ${doc.status})${doc.source_url ? ` ${doc.source_url}` : ""}`,
  );
  const footer = nextOffset === null ? "" : `More documents follow: call ${LIST_DOCUMENTS_TOOL} again with offset ${nextOffset}.`;
  const text = documents.length ? [lines.join("\n"), footer].filter(Boolean).join("\n\n") : "No documents at this offset.";
  return success(text, { knowledge_base_id: store.id, documents, next_offset: nextOffset });
}

const HANDLERS: Record<string, (ctx: KnowledgeContext) => Promise<McpToolOutcome>> = {
  [SEARCH_KNOWLEDGE_TOOL]: searchKnowledge,
  [LIST_KNOWLEDGE_BASES_TOOL]: listKnowledgeBases,
  [READ_DOCUMENT_TOOL]: readDocument,
  [LIST_DOCUMENTS_TOOL]: listDocuments,
};

function allowedTool(spec: McpKnowledgeSpec, tool: string): boolean {
  return knowledgeToolSpecs(spec).some((candidate) => candidate.name === tool);
}

export async function callKnowledge(
  spec: McpKnowledgeSpec,
  tool: string,
  args: JsonMap,
  caller: Principal | null,
  signal: AbortSignal = AbortSignal.timeout(KNOWLEDGE_TOOL_TIMEOUT_MS),
): Promise<McpToolOutcome> {
  if (!caller) return failure("This tool needs a signed-in caller.");
  const handler = HANDLERS[tool];
  if (!handler || !allowedTool(spec, tool)) return failure(`Unknown tool ${tool}.`);
  try {
    if (signal.aborted) throw clientClosedError();
    allowEndpoint(caller, VECTOR_STORES_PATH);
    await assertKnowledgeEnabled(caller.orgId || null);
    return await handler({ spec, args, caller, signal });
  } catch (err) {
    if (err instanceof ToolInputError) return failure(err.message);
    if (isClientClosed(err) || (signal.aborted && !(err instanceof GateError)))
      return failure(`${tool} stopped because the request ended or ran out of time.`);
    if (err instanceof GateError) return { ...failure(`${tool} failed: ${err.message}`), cause: err };
    logger.warn("mcp.knowledge_failed", { tool, ...errorFields(err) });
    return failure(`${tool} failed.`);
  }
}
