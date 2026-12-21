import "server-only";
import db from "@/lib/db/prisma";
import { containsPattern, prefixPattern } from "@/lib/db/like";
import { allowEndpoint } from "@/lib/gateway/access/gate";
import { GateError } from "@/lib/gateway/errors";
import { cursorOffset } from "@/lib/mcp/endpoint-features";
import {
  INVALID_PARAMS,
  McpEndpointError,
  resourceNotFound,
  type McpCompletion,
  type McpEndpointFeatures,
  type McpPromptProvider,
  type McpResourceProvider,
} from "@/lib/mcp/endpoint";
import { SEARCH_KNOWLEDGE_TOOL } from "@/lib/mcp/knowledge-tool-names";
import { callKnowledge, knowledgeStoresFor } from "@/lib/mcp/knowledge-tools";
import { assertKnowledgeEnabled } from "@/lib/rag/access";
import type { JsonMap, Principal } from "@/types/gateway";
import type { McpKnowledgeSpec, McpPage } from "@/types/mcp";
import type { VectorStoreRow } from "@/types/rag";

export const KB_URI_SCHEME = "llmhub-kb";
export const KB_RESOURCE_PAGE = 100;
export const KB_RESOURCE_MAX_CHARS = 512_000;
export const KB_PROMPT_MAX_CHARS = 100_000;
export const KB_COMPLETION_LIMIT = 100;
export const ANSWER_PROMPT = "answer_with_citations";
export const SUMMARIZE_PROMPT = "summarize_document";

const VECTOR_STORES_PATH = "/v1/vector_stores";
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_QUERY = 2_000;

type Parsed = { kind: "document"; storeId: string; fileId: string } | { kind: "search"; storeId: string; query: string };

type KeysetCursor = { s: string; f: string };

export function kbDocumentUri(storeId: string, fileId: string): string {
  return `${KB_URI_SCHEME}://${storeId}/${fileId}`;
}

export function kbSearchUri(storeId: string, query: string): string {
  return `${KB_URI_SCHEME}://${storeId}/search?q=${encodeURIComponent(query)}`;
}

export function parseKbUri(uri: string): Parsed | null {
  if (!URL.canParse(uri)) return null;
  const url = new URL(uri);
  if (url.protocol !== `${KB_URI_SCHEME}:` || url.username || url.password || url.port) return null;
  const storeId = url.hostname;
  const segments = url.pathname.split("/").filter(Boolean);
  if (!ID_PATTERN.test(storeId) || segments.length !== 1) return null;
  const [segment] = segments as [string];
  if (segment === "search") {
    const query = (url.searchParams.get("q") ?? "").trim();
    return query && query.length <= MAX_QUERY ? { kind: "search", storeId, query } : null;
  }
  return ID_PATTERN.test(segment) && !url.search ? { kind: "document", storeId, fileId: segment } : null;
}

function encodeKeyset(cursor: KeysetCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeKeyset(cursor: string | undefined): KeysetCursor | null | undefined {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<KeysetCursor>;
    return typeof parsed.s === "string" && typeof parsed.f === "string" ? { s: parsed.s, f: parsed.f } : null;
  } catch {
    return null;
  }
}

function invalidCursor(): McpEndpointError {
  return new McpEndpointError(INVALID_PARAMS, "Invalid cursor");
}

async function open(principal: Principal): Promise<boolean> {
  try {
    allowEndpoint(principal, VECTOR_STORES_PATH);
    await assertKnowledgeEnabled(principal.orgId || null);
    return true;
  } catch (err) {
    if (err instanceof GateError) return false;
    throw err;
  }
}

function sourceUrlOf(origin: string, externalId: string): string | null {
  return origin === "url" && /^https?:\/\//i.test(externalId) ? externalId : null;
}

type FileRow = { storeId: string; fileId: string; filename: string; title: string; origin: string; externalId: string; updatedAt: Date };

function resourceOf(row: FileRow, store: VectorStoreRow | undefined): JsonMap {
  const source = sourceUrlOf(row.origin, row.externalId);
  const base = store?.name || row.storeId;
  return {
    uri: kbDocumentUri(row.storeId, row.fileId),
    name: row.filename || row.fileId,
    title: row.title || row.filename || row.fileId,
    description: source ? `${base}: ${source}` : base,
    mimeType: "text/plain",
    annotations: { audience: ["user", "assistant"], lastModified: row.updatedAt.toISOString() },
  };
}

function clipped(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n\n[truncated: ${text.length - max} more characters]` : text;
}

const FILE_COLUMNS = ["storeId", "fileId", "filename", "title", "origin", "externalId", "updatedAt"] as const;

export function kbFeatures(spec: McpKnowledgeSpec, principal: Principal): McpEndpointFeatures {
  if (!spec.allowRead) return {};
  let pending: Promise<VectorStoreRow[]> | null = null;
  const stores = () => (pending ??= open(principal).then((ok) => (ok ? knowledgeStoresFor(spec, principal) : [])));
  const storeOf = async (id: string) => (await stores()).find((store) => store.id === id) ?? null;

  const documentText = async (storeId: string, fileId: string, max: number): Promise<{ row: FileRow; text: string } | null> => {
    if (!(await storeOf(storeId))) return null;
    const row = await db.orm.public.VectorStoreFile.where({ storeId, fileId })
      .select(...FILE_COLUMNS, "status")
      .first();
    if (!row || row.status !== "completed") return null;
    const chunks = await db.orm.public.VectorChunk.where({ storeId, fileId })
      .orderBy((chunk) => chunk.position.asc())
      .select("text")
      .all();
    let text = "";
    for (const chunk of chunks) {
      text += (text ? "\n\n" : "") + chunk.text;
      if (text.length > max) break;
    }
    return { row, text: clipped(text, max) };
  };

  const search = async (storeId: string, query: string, signal: AbortSignal): Promise<string> => {
    if (!(await storeOf(storeId))) throw resourceNotFound(kbSearchUri(storeId, query));
    const outcome = await callKnowledge(spec, SEARCH_KNOWLEDGE_TOOL, { query, knowledge_base_ids: [storeId] }, principal, signal);
    if (outcome.isError) throw new McpEndpointError(INVALID_PARAMS, outcome.text);
    return outcome.text;
  };

  const resources: McpResourceProvider = {
    subscribe: true,
    listChanged: true,
    async list(cursor): Promise<McpPage> {
      const after = decodeKeyset(cursor);
      if (after === null) throw invalidCursor();
      const rows = await stores();
      if (!rows.length) return { items: [] };
      const byId = new Map(rows.map((store) => [store.id, store]));
      const storeIds = rows.map((store) => store.id);
      const files = await db.orm.public.VectorStoreFile.where((file, { fns }) =>
        fns.and(
          file.storeId.in(storeIds),
          file.status.eq("completed"),
          ...(after ? [fns.or(file.storeId.gt(after.s), fns.and(file.storeId.eq(after.s), file.fileId.gt(after.f)))] : []),
        ),
      )
        .orderBy([(file) => file.storeId.asc(), (file) => file.fileId.asc()])
        .limit(KB_RESOURCE_PAGE + 1)
        .select(...FILE_COLUMNS)
        .all();
      const page = files.slice(0, KB_RESOURCE_PAGE);
      const last = page.at(-1);
      return {
        items: page.map((row) => resourceOf(row, byId.get(row.storeId))),
        ...(files.length > KB_RESOURCE_PAGE && last ? { nextCursor: encodeKeyset({ s: last.storeId, f: last.fileId }) } : {}),
      };
    },
    async templates(cursor): Promise<McpPage> {
      if (cursorOffset(cursor) !== 0) throw invalidCursor();
      if (!(await stores()).length) return { items: [] };
      return {
        items: [
          {
            uriTemplate: `${KB_URI_SCHEME}://{knowledge_base_id}/{document_id}`,
            name: "knowledge_document",
            title: "Knowledge base document",
            description: "The extracted text of one document in a knowledge base.",
            mimeType: "text/plain",
          },
          {
            uriTemplate: `${KB_URI_SCHEME}://{knowledge_base_id}/search{?q}`,
            name: "knowledge_search",
            title: "Knowledge base search",
            description: "The passages of one knowledge base that best match the query q, with document ids for citations.",
            mimeType: "text/plain",
          },
        ],
      };
    },
    async read(uri, signal) {
      const parsed = parseKbUri(uri);
      if (!parsed) throw resourceNotFound(uri);
      if (parsed.kind === "search") return [{ uri, mimeType: "text/plain", text: await search(parsed.storeId, parsed.query, signal) }];
      const document = await documentText(parsed.storeId, parsed.fileId, KB_RESOURCE_MAX_CHARS);
      if (!document) throw resourceNotFound(uri);
      return [{ uri, mimeType: "text/plain", text: document.text }];
    },
    async fingerprint() {
      const rows = await stores();
      if (!rows.length) return "";
      const storeIds = rows.map((store) => store.id);
      const summary = await db.orm.public.VectorStoreFile.where((file, { fns }) =>
        fns.and(file.storeId.in(storeIds), file.status.eq("completed")),
      ).aggregate((aggregate) => ({ files: aggregate.count(), updatedAt: aggregate.max("updatedAt") }));
      return `${storeIds.join(",")}:${summary.files}:${summary.updatedAt?.toISOString() ?? ""}`;
    },
    async versions(uris) {
      const wanted = uris.flatMap((uri) => {
        const parsed = parseKbUri(uri);
        return parsed?.kind === "document" ? [{ uri, ...parsed }] : [];
      });
      const out = new Map<string, string>();
      if (!wanted.length) return out;
      const readable = new Set((await stores()).map((store) => store.id));
      const visible = wanted.filter((item) => readable.has(item.storeId));
      const rows = visible.length
        ? await db.orm.public.VectorStoreFile.where((file, { fns }) =>
            fns.or(...visible.map((item) => fns.and(file.storeId.eq(item.storeId), file.fileId.eq(item.fileId)))),
          )
            .select("storeId", "fileId", "status", "updatedAt")
            .all()
        : [];
      const found = new Map(rows.map((row) => [`${row.storeId}/${row.fileId}`, `${row.status}:${row.updatedAt.toISOString()}`]));
      for (const item of wanted) out.set(item.uri, found.get(`${item.storeId}/${item.fileId}`) ?? "gone");
      return out;
    },
  };

  const promptList: JsonMap[] = [
    {
      name: ANSWER_PROMPT,
      title: "Answer from knowledge bases with citations",
      description: "Searches the knowledge bases for a question and asks for an answer that cites the documents it used.",
      arguments: [
        { name: "question", description: "The question to answer.", required: true },
        { name: "knowledge_base_id", description: "Limit the search to one knowledge base.", required: false },
      ],
    },
    {
      name: SUMMARIZE_PROMPT,
      title: "Summarize a knowledge base document",
      description: "Loads one document and asks for a summary with its key points.",
      arguments: [
        { name: "knowledge_base_id", description: "The knowledge base that holds the document.", required: true },
        { name: "document_id", description: "The document to summarize.", required: true },
      ],
    },
  ];

  const prompts: McpPromptProvider = {
    listChanged: false,
    async list(cursor) {
      if (cursorOffset(cursor) !== 0) throw invalidCursor();
      return { items: (await stores()).length ? promptList : [] };
    },
    async get(name, args, signal) {
      if (!(await stores()).length) throw new McpEndpointError(INVALID_PARAMS, `Unknown prompt: ${name}`);
      if (name === ANSWER_PROMPT) return answerPrompt(args, signal);
      if (name === SUMMARIZE_PROMPT) return summarizePrompt(args);
      throw new McpEndpointError(INVALID_PARAMS, `Unknown prompt: ${name}`);
    },
  };

  const answerPrompt = async (args: Record<string, string>, signal: AbortSignal): Promise<JsonMap> => {
    const question = (args.question ?? "").trim().slice(0, MAX_QUERY);
    if (!question) throw new McpEndpointError(INVALID_PARAMS, "Missing required argument: question");
    const storeId = (args.knowledge_base_id ?? "").trim();
    if (storeId && !(await storeOf(storeId))) throw new McpEndpointError(INVALID_PARAMS, "Unknown knowledge base");
    const ids = storeId ? [storeId] : (await stores()).map((store) => store.id);
    const outcome = await callKnowledge(spec, SEARCH_KNOWLEDGE_TOOL, { query: question, knowledge_base_ids: ids }, principal, signal);
    const uri = storeId ? kbSearchUri(storeId, question) : `${KB_URI_SCHEME}://search?q=${encodeURIComponent(question)}`;
    return {
      description: `Answer "${question.slice(0, 120)}" from the knowledge bases with citations.`,
      messages: [
        { role: "user", content: { type: "resource", resource: { uri, mimeType: "text/plain", text: outcome.text } } },
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Answer this question using only the knowledge base passages above: ${question}`,
              "Cite every statement with the document title and document_id in square brackets, for example [Handbook, file-abc123].",
              "If the passages do not answer the question, say so instead of guessing.",
            ].join("\n"),
          },
        },
      ],
    };
  };

  const summarizePrompt = async (args: Record<string, string>): Promise<JsonMap> => {
    const storeId = (args.knowledge_base_id ?? "").trim();
    const fileId = (args.document_id ?? "").trim();
    if (!storeId || !fileId) throw new McpEndpointError(INVALID_PARAMS, "Missing required arguments: knowledge_base_id and document_id");
    const document = await documentText(storeId, fileId, KB_PROMPT_MAX_CHARS);
    if (!document) throw new McpEndpointError(INVALID_PARAMS, "Unknown or unreadable document");
    const title = document.row.title || document.row.filename || fileId;
    return {
      description: `Summarize "${title.slice(0, 120)}".`,
      messages: [
        {
          role: "user",
          content: { type: "resource", resource: { uri: kbDocumentUri(storeId, fileId), mimeType: "text/plain", text: document.text } },
        },
        {
          role: "user",
          content: { type: "text", text: `Summarize the document "${title}" above. List its key points and cite it as [${title}, ${fileId}].` },
        },
      ],
    };
  };

  const complete = async (ref: JsonMap, argument: { name: string; value: string }, context: Record<string, string>): Promise<McpCompletion> => {
    const needle = argument.value.trim().toLowerCase();
    const rows = await stores();
    if (argument.name === "knowledge_base_id") {
      const values = rows
        .filter((store) => !needle || store.id.toLowerCase().startsWith(needle) || store.name.toLowerCase().includes(needle))
        .map((store) => store.id);
      return { values: values.slice(0, KB_COMPLETION_LIMIT), total: values.length, hasMore: values.length > KB_COMPLETION_LIMIT };
    }
    if (argument.name !== "document_id") return { values: [] };
    const storeId = context.knowledge_base_id || (rows.length === 1 ? rows[0]!.id : "");
    if (!storeId || !rows.some((store) => store.id === storeId)) return { values: [] };
    const prefix = argument.value.trim();
    const files = await db.orm.public.VectorStoreFile.where((file, { fns }) =>
      fns.and(
        file.storeId.eq(storeId),
        file.status.eq("completed"),
        ...(needle
          ? [
              fns.or(
                file.fileId.like(prefixPattern(prefix)),
                file.title.ilike(containsPattern(needle)),
                file.filename.ilike(containsPattern(needle)),
              ),
            ]
          : []),
      ),
    )
      .orderBy((file) => file.fileId.asc())
      .limit(KB_COMPLETION_LIMIT + 1)
      .select("fileId")
      .all();
    return { values: files.slice(0, KB_COMPLETION_LIMIT).map((row) => row.fileId), hasMore: files.length > KB_COMPLETION_LIMIT };
  };

  return { resources, prompts, complete };
}
