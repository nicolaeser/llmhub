import "server-only";
import db from "@/lib/db/prisma";
import { systemPrincipal } from "@/lib/gateway/access/system-principal";
import { usageFromUnknown } from "@/lib/gateway/billing/billing";
import { meter } from "@/lib/gateway/billing/meter";
import { modelAlias } from "@/lib/gateway/catalog/model-alias";
import { asRecord } from "@/lib/gateway/core";
import { chatOnce, withDeployment } from "@/lib/gateway/dispatch/chat";
import { GateError } from "@/lib/gateway/errors";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { addressInText, basePathOf, normalizeBaseUrl, rebaseTools } from "@/lib/mcp/base-url";
import {
  DRAFT_TIME_MS,
  JEV_RESERVE_MS,
  coverageCounts,
  discoverOperations,
  draftCoverage,
  finishPending,
  turnOf,
} from "@/lib/mcp/builder-agent";
import { reviewSummary } from "@/lib/mcp/builder-judge";
import { endpointHints } from "@/lib/mcp/docs-content";
import { crawlBudget, crawlDocs, fetchSitePage, withoutSecrets } from "@/lib/mcp/docs-crawl";
import { memoryDocsLibrary, operationContextReader, type Embed } from "@/lib/mcp/docs-index";
import {
  addDiscovered,
  inventoryCollector,
  operationKeyOf,
  specOperationName,
  toolKey,
  withoutOperationName,
  type InventoryPage,
} from "@/lib/mcp/docs-inventory";
import { sameSite } from "@/lib/mcp/docs-login";
import { docsLink, linkedText } from "@/lib/mcp/docs-source";
import { McpSourceError } from "@/lib/mcp/errors";
import { PICK_SYSTEM, mergeTools, readPick, templateAllows } from "@/lib/mcp/hosted";
import { importOpenApi, readApiDocument, type ApiDocuments } from "@/lib/mcp/openapi";
import { guardedFetch } from "@/lib/mcp/transport";
import { requireMcpManager } from "@/lib/mcp/scope";
import { featureModelChoices } from "@/lib/models/aliases";
import { featureModel } from "@/lib/models/feature-models";
import { extensionOf, extractDocument } from "@/lib/rag/extract";
import { embedTexts, ocrDocument } from "@/lib/rag/models";
import {
  BUILDER_JEV_MODEL_KEY,
  BUILDER_MODEL_KEY,
  MAX_BUILDER_FILES,
  MAX_BUILDER_FILE_BYTES,
  MAX_BUILDER_UPLOAD_BYTES,
  MAX_HOSTED_TOOLS,
  builderDraftSchema,
  builderModelSchema,
} from "@/schemas/mcp";
import type { JsonMap } from "@/types/gateway";
import type {
  HostedTool,
  McpApiAddress,
  McpBuilderCallOptions,
  McpBuilderComplete,
  McpBuilderModel,
  McpBuilderTemplate,
  McpBuilderTurn,
  McpBuilderUpload,
  McpCrawlBudget,
  McpCrawlSummary,
  McpDocsCrawl,
  McpDocsFetched,
  McpDocsLink,
  McpDocsSite,
  McpDocsSource,
  McpDocsSourceRef,
  McpDraft,
  McpDraftServer,
} from "@/types/mcp";
import type { McpCoverage, McpCoverageState, McpDocsLibrary, McpInventory, McpSpecExtras } from "@/types/mcp-build";
import type { McpDocsManualPage } from "@/types/mcp-docs";
import type { Extraction } from "@/types/rag";

const DRAFT_MAX_TOKENS = 16_000;
const MAX_FILE_NAME = 200;
const MODEL_IMAGE = /^data:image\/(?:png|jpeg|webp|gif);base64,/;
const LINKED_FILE_TYPES = /^(?:application\/pdf|image\/|application\/vnd\.openxmlformats-officedocument\.)/i;
const LINKED_FILE_EXTENSIONS = new Set(["pdf", "docx", "pptx", "xlsx", "png", "jpg", "jpeg", "webp", "gif"]);
const CONTEXT_LIMIT = /context[ _-]?(?:length|window)|too many tokens|prompt is too long|maximum.{0,40}tokens/i;
const MODEL_INPUT_STATUSES = new Set([400, 413, 415, 422]);
const DRAFT_CODES = new Set(["MCP_BUILDER_MODEL", "MCP_BUILDER_DRAFT", "MCP_BUILDER_EMPTY"]);
const BUILDER_FEATURE = "mcp_builder";
const IN_REQUEST_REVIEW_ROUNDS = 2;
const OCR_ENDPOINT = "mcp_builder:upload";
const EMBED_ENDPOINT = "mcp_builder:docs_index";

type LinkRead = { sources: McpDocsSource[]; site: McpDocsSite | null; crawl: boolean };

function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error("VALIDATION");
  return parsed.data;
}

function contextLimited(err: GateError): boolean {
  return err.status === 413 || err.code === "context_length_exceeded" || CONTEXT_LIMIT.test(err.message);
}

export async function builderModels(): Promise<McpBuilderModel[]> {
  return (await featureModelChoices())
    .filter((choice) => choice.role === "chat")
    .map((choice) => ({ alias: choice.alias, label: choice.label, internal: choice.internal }));
}

async function builderAlias(): Promise<string> {
  const alias = await featureModel(BUILDER_FEATURE, "chat");
  if (!alias) return "";
  return (await builderModels()).some((model) => model.alias === alias) ? alias : "";
}

type CallMemo = { structured: boolean | null };

function requestVariants(messages: JsonMap[], tools: JsonMap[] | null): JsonMap[] {
  const plain = [{ messages, max_tokens: DRAFT_MAX_TOKENS }, { messages }];
  if (!tools) return plain;
  const withTools = [
    { messages, tools, max_tokens: DRAFT_MAX_TOKENS },
    { messages, tools },
  ];
  return messages.some((message) => message.role === "tool") ? withTools : [...withTools, ...plain];
}

function formattedVariants(variants: JsonMap[], responseFormat: JsonMap | undefined, memo: CallMemo): JsonMap[] {
  if (!responseFormat || memo.structured === false) return variants;
  return [{ ...variants[0]!, response_format: responseFormat }, ...variants];
}

async function complete(
  alias: string,
  messages: JsonMap[],
  tools: JsonMap[] | null = null,
  options: McpBuilderCallOptions = {},
  memo: CallMemo = { structured: null },
): Promise<McpBuilderTurn> {
  const variants = formattedVariants(requestVariants(messages, tools), options.responseFormat, memo);
  const principal = systemPrincipal(BUILDER_FEATURE);
  const usage = meter(principal, alias);
  let routed;
  try {
    routed = await withDeployment(
      [alias],
      {},
      async (deployment, group) => {
        for (let at = 0; ; at += 1) {
          const body = variants[at]!;
          try {
            const json = await chatOnce(deployment, group, body, alias);
            return {
              json,
              tools: "tools" in body,
              structured: "response_format" in body,
              formatRefused: at === 1 && "response_format" in variants[0]!,
            };
          } catch (err) {
            if (at === variants.length - 1 || !(err instanceof GateError) || err.status !== 400 || contextLimited(err)) throw err;
          }
        }
      },
      { pool: "internal", principal },
    );
  } catch (err) {
    await usage.fail(err);
    if (err instanceof GateError && err.code === "model_not_found") throw new Error("MCP_BUILDER_MODEL", { cause: err });
    throw err;
  }
  const { json, tools: withTools, structured, formatRefused } = routed.result;
  if (structured) memo.structured = true;
  else if (formatRefused && memo.structured === null) {
    memo.structured = false;
    logger.info("mcp.builder_structured_unsupported", { alias });
  }
  const tokens = usageFromUnknown(asRecord(json)?.usage, json);
  await usage.ok(routed, tokens);
  return { ...turnOf(json, withTools), usage: { inputTokens: tokens.prompt_tokens ?? 0, outputTokens: tokens.completion_tokens ?? 0 } };
}

function fileName(raw: string, fallback: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const clean = [...base]
    .filter((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127)
    .join("")
    .trim();
  return clean.slice(0, MAX_FILE_NAME) || fallback;
}

function sourceLabel(ref: McpDocsSourceRef): string {
  return ref.kind === "text" ? "pasted text" : ref.name;
}

function textSource(ref: McpDocsSourceRef, text: string, link: string): McpDocsSource {
  return { ref, text, link, pages: [{ url: "", title: "", text }] };
}

function readFile(ref: McpDocsSourceRef, filename: string, upload: McpBuilderUpload, pointer: string): McpDocsSource {
  let extraction: Extraction;
  try {
    extraction = extractDocument({ filename, contentType: upload.type, payload: upload.bytes });
  } catch {
    throw new McpSourceError("MCP_BUILDER_FILE_UNSUPPORTED", pointer);
  }
  if (extraction.kind === "text" && extraction.text.trim()) return textSource(ref, extraction.text, "");
  if (extraction.kind === "ocr") {
    const { document } = extraction;
    if (typeof document.document_url === "string") {
      return { ref, part: { type: "file", file: { filename, file_data: document.document_url } } };
    }
    if (typeof document.image_url === "string" && MODEL_IMAGE.test(document.image_url)) {
      return { ref, part: { type: "image_url", image_url: { url: document.image_url } } };
    }
  }
  throw new McpSourceError("MCP_BUILDER_FILE_UNSUPPORTED", pointer);
}

function readUploads(uploads: McpBuilderUpload[]): McpDocsSource[] {
  if (uploads.length > MAX_BUILDER_FILES) throw new Error("MCP_BUILDER_FILES_COUNT");
  uploads.forEach((upload, index) => {
    if (upload.bytes.byteLength > MAX_BUILDER_FILE_BYTES) throw new McpSourceError("MCP_BUILDER_FILE_SIZE", `#/files/${index}`);
  });
  const total = uploads.reduce((sum, upload) => sum + upload.bytes.byteLength, 0);
  if (total > MAX_BUILDER_UPLOAD_BYTES) throw new Error("MCP_BUILDER_FILES_SIZE");
  return uploads.map((upload, index) => {
    const name = fileName(upload.name, `file-${index + 1}`);
    return readFile({ kind: "file", name }, name, upload, `#/files/${index}`);
  });
}

export async function uploadPages(uploads: McpBuilderUpload[]): Promise<McpDocsManualPage[]> {
  const sources = readUploads(uploads);
  const ocrModel = sources.some((source) => "part" in source) ? await featureModel("knowledge", "ocr") : "";
  const pages: McpDocsManualPage[] = [];
  for (const [index, source] of sources.entries()) {
    if ("text" in source) {
      pages.push({ name: source.ref.name, kind: "file", text: source.text });
      continue;
    }
    const pointer = `#/files/${index}`;
    if (!ocrModel) throw new McpSourceError("MCP_BUILDER_FILE_UNSUPPORTED", pointer);
    const file = asRecord(source.part.file);
    const image = asRecord(source.part.image_url);
    const document: JsonMap =
      typeof file?.file_data === "string"
        ? { type: "document_url", document_url: file.file_data }
        : { type: "image_url", image_url: typeof image?.url === "string" ? image.url : "" };
    let text = "";
    try {
      text = await ocrDocument({ principal: systemPrincipal(BUILDER_FEATURE), endpoint: OCR_ENDPOINT, model: ocrModel, document });
    } catch (err) {
      logger.warn("mcp.builder_upload_ocr_failed", errorFields(err));
    }
    if (!text.trim()) throw new McpSourceError("MCP_BUILDER_FILE_UNSUPPORTED", pointer);
    pages.push({ name: source.ref.name, kind: "file", text });
  }
  return pages;
}

function withoutSearch(url: URL): string {
  const copy = new URL(url);
  copy.search = "";
  return copy.toString();
}

async function readLink(link: McpDocsLink, index: number, pointer: string, budget: McpCrawlBudget): Promise<LinkRead> {
  const ref: McpDocsSourceRef = { kind: "link", name: new URL(link.url).host };
  let crawled: McpDocsCrawl;
  try {
    crawled = await crawlDocs(link, index, guardedFetch(link.internal), budget);
  } catch (err) {
    throw new McpSourceError(err instanceof Error && /^MCP_[A-Z_]+$/.test(err.message) ? err.message : "MCP_BUILDER_FETCH", pointer);
  }
  const { first, site } = crawled;
  if (site) {
    const spec = site.specs[0];
    const sources: McpDocsSource[] = spec
      ? [textSource(ref, spec.text, withoutSearch(new URL(spec.url)))]
      : [{ ref, text: site.pages[0]?.text ?? "", link: withoutSearch(first.url), pages: site.pages }];
    return { sources, site, crawl: link.crawl };
  }
  const name = fileName(first.url.pathname, ref.name);
  if (LINKED_FILE_TYPES.test(first.contentType) || LINKED_FILE_EXTENSIONS.has(extensionOf(name))) {
    return { sources: [readFile(ref, name, { name, type: first.contentType, bytes: first.bytes }, pointer)], site: null, crawl: false };
  }
  const text = withoutSecrets(linkedText(first), { type: link.auth, name: link.name, secret: link.secret });
  return { sources: [textSource(ref, text, withoutSearch(first.url))], site: null, crawl: false };
}

export async function setBuilderModel(raw: unknown): Promise<{ model: string }> {
  await requireMcpManager();
  const alias = modelAlias(parse(builderModelSchema, raw));
  if (alias && !(await builderModels()).some((model) => model.alias === alias)) throw new Error("MCP_BUILDER_MODEL");
  await db.orm.public.Setting.upsert({
    create: { key: BUILDER_MODEL_KEY, value: alias },
    update: { value: alias },
    conflictOn: { key: BUILDER_MODEL_KEY },
  });

  return { model: alias };
}

export async function loadBuilderJevModel(): Promise<{ model: string; effective: string }> {
  await requireMcpManager();
  const model = await featureModel(BUILDER_FEATURE, "jev");
  const builder = await builderAlias();
  return { model, effective: await builderJevAlias(builder) };
}

export async function saveBuilderJevModel(raw: unknown): Promise<{ model: string }> {
  await requireMcpManager();
  const alias = modelAlias(parse(builderModelSchema, raw));
  if (alias && !(await builderModels()).some((model) => model.alias === alias)) throw new Error("MCP_BUILDER_MODEL");
  await db.orm.public.Setting.upsert({
    create: { key: BUILDER_JEV_MODEL_KEY, value: alias },
    update: { value: alias },
    conflictOn: { key: BUILDER_JEV_MODEL_KEY },
  });
  return { model: alias };
}

export async function builderJevAlias(fallback: string): Promise<string> {
  const alias = await featureModel(BUILDER_FEATURE, "jev");
  if (alias && (await builderModels()).some((model) => model.alias === alias)) return alias;
  return fallback;
}

export async function pickOperations(instruction: string, tools: HostedTool[], completeWith?: McpBuilderComplete): Promise<string[] | null> {
  const alias = completeWith ? "" : await builderAlias();
  if (!completeWith && !alias) return null;
  const ask: McpBuilderComplete = completeWith ?? builderComplete(alias);
  const operations = tools.map((tool) => `${tool.name} ${tool.method} ${tool.path} ${tool.title}`).join("\n");
  try {
    const answer = await ask(
      [
        { role: "system", content: PICK_SYSTEM },
        { role: "user", content: `Request:\n${instruction}\n\nOperations:\n${operations}` },
      ],
      null,
    );
    return readPick(answer.text, tools);
  } catch (err) {
    logger.warn("mcp.builder_pick_failed", errorFields(err));
    return null;
  }
}

export async function docsEmbedder(): Promise<Embed | null> {
  const model = await featureModel("knowledge", "embedding");
  if (!model) return null;
  const principal = systemPrincipal(BUILDER_FEATURE);
  return (texts) => embedTexts({ principal, endpoint: EMBED_ENDPOINT, model, dimensions: 0, texts });
}

export async function requireBuilderAlias(): Promise<string> {
  const alias = await builderAlias();
  if (!alias) throw new Error("MCP_BUILDER_MODEL");
  return alias;
}

export function builderComplete(alias: string): McpBuilderComplete {
  const memo: CallMemo = { structured: null };
  return (messages, tools, options) => complete(alias, messages, tools, options, memo);
}

export type SpecImport = {
  server: McpDraftServer;
  tools: HostedTool[];
  picked: Set<string> | null;
  used: string[];
  unused: string[];
  extras?: McpSpecExtras;
};

export async function importSpecs(
  specs: { url: string; document: JsonMap }[],
  template: McpBuilderTemplate,
  instruction: string,
  address: McpApiAddress,
  limit: number,
  completeWith?: McpBuilderComplete,
  documents?: ApiDocuments,
): Promise<SpecImport | null> {
  const linked: ApiDocuments = documents ?? new Map(specs.map((spec) => [spec.url, spec.document]));
  let server: McpDraftServer | null = null;
  let extras: McpSpecExtras | undefined;
  let tools: HostedTool[] = [];
  const used: string[] = [];
  const unused: string[] = [];
  for (const spec of specs) {
    const imported = importOpenApi(spec.document, spec.url, address, linked);
    if (!imported.tools.length) {
      unused.push(spec.url);
      continue;
    }
    if (server && normalizeBaseUrl(imported.server.baseUrl) !== normalizeBaseUrl(server.baseUrl)) {
      unused.push(spec.url);
      continue;
    }
    server ??= imported.server;
    extras ??= imported.spec && Object.keys(imported.spec).length ? imported.spec : undefined;
    used.push(spec.url);
    tools = mergeTools(tools, rebaseTools(server.baseUrl, imported.tools), limit);
  }
  if (!server || !tools.length) return null;
  const picked = template === "custom" ? await pickOperations(instruction, tools, completeWith) : null;
  return { server, tools, picked: picked ? new Set(picked) : null, used, unused, ...(extras ? { extras } : {}) };
}

export function applySpecImport(state: McpCoverageState, imported: SpecImport, template: McpBuilderTemplate, basePath: string): void {
  state.server ??= imported.server;
  state.extras ??= imported.extras;
  state.tools = mergeTools(state.tools, imported.tools, Number.MAX_SAFE_INTEGER);
  const serverBase = basePathOf(normalizeBaseUrl(state.server.baseUrl));
  const byKey = new Map<string, HostedTool[]>();
  for (const tool of imported.tools) {
    const key = toolKey(tool, basePath, serverBase);
    byKey.set(key, [...(byKey.get(key) ?? []), tool]);
  }
  const taken = new Set<string>();
  for (const operation of state.operations) {
    if (operation.status !== "pending" || !operation.sources.some((source) => source.origin === "spec")) continue;
    const named = specOperationName(operation.path);
    const candidates =
      byKey.get(operationKeyOf({ method: operation.method, path: withoutOperationName(operation.path) }, basePath, serverBase)) ?? [];
    const tool = (named ? candidates.find((entry) => entry.name === named) : undefined) ?? candidates.find((entry) => !taken.has(entry.name));
    if (tool) taken.add(tool.name);
    if (!tool) {
      operation.status = "failed";
      operation.code = imported.tools.length >= MAX_HOSTED_TOOLS ? "limit" : "convert";
      continue;
    }
    operation.tool = tool.name;
    if (!templateAllows(template, tool.action)) {
      operation.status = "skipped";
      operation.code = "template";
    } else if (imported.picked && !imported.picked.has(tool.name)) {
      operation.status = "skipped";
      operation.code = "instruction";
    } else {
      operation.status = "covered";
      operation.code = "";
    }
  }
}

export function coverageOf(state: McpCoverageState, inventory: Pick<McpInventory, "emptyPages" | "specs">): McpCoverage {
  const fromSpec = state.operations.filter((operation) => operation.sources.some((source) => source.origin === "spec")).length;
  const mode = !fromSpec ? "docs" : fromSpec === state.operations.length ? "spec" : "mixed";
  return {
    mode,
    ...coverageCounts(state.operations),
    operations: state.operations,
    emptyPages: inventory.emptyPages,
    extraTools: state.extraTools,
    specs: inventory.specs,
    ...(state.review ? { review: reviewSummary(state.review, state.operations) } : {}),
  };
}

export function includedTools(state: McpCoverageState): string[] {
  const off = new Set(
    state.operations.filter((operation) => operation.status === "skipped" && operation.tool).map((operation) => operation.tool),
  );
  return state.tools.filter((tool) => !off.has(tool.name)).map((tool) => tool.name);
}

export function draftFromState(
  state: McpCoverageState,
  coverage: McpCoverage,
  meta: { address: McpApiAddress; importedFrom: McpDocsSourceRef | null; crawls: McpCrawlSummary[] },
): McpDraft {
  if (!state.server) throw new Error("MCP_BUILDER_DRAFT");
  if (!state.tools.length) throw new Error("MCP_BUILDER_EMPTY");
  const drafted = normalizeBaseUrl(state.server.baseUrl);
  const baseUrl = meta.address.given || (/^https?:\/\/[^/]/.test(drafted) ? drafted : meta.address.hinted || drafted);
  const tools = rebaseTools(baseUrl, state.tools);
  return {
    ...state.server,
    baseUrl,
    tools,
    included: includedTools({ ...state, tools }),
    source: coverage.mode === "spec" ? "openapi" : "model",
    operations: coverage.total,
    importedFrom: meta.importedFrom,
    unused: [],
    crawls: meta.crawls,
    passes: state.passes,
    parts: state.passes,
    coverage,
  };
}

export function draftFailure(err: unknown, attached: boolean): Error {
  if (err instanceof Error && DRAFT_CODES.has(err.message)) return err;
  if (err instanceof GateError && MODEL_INPUT_STATUSES.has(err.status)) {
    if (contextLimited(err)) return new Error("MCP_BUILDER_DOCS_LONG", { cause: err });
    if (attached) return new Error("MCP_BUILDER_MODEL_FILES", { cause: err });
  }
  return new Error("MCP_BUILDER_DRAFT", { cause: err });
}

function sitePageFetcher(sites: McpDocsSite[]): McpDocsLibrary["fetch"] {
  if (!sites.length) return null;
  return async (raw: string): Promise<McpDocsFetched> => {
    const site = URL.canParse(raw) ? sites.find((entry) => sameSite(entry.session.start, new URL(raw))) : undefined;
    if (!site) return { error: "Only pages on the site of a documentation link with sub pages turned on can be fetched." };
    return fetchSitePage(site, raw);
  };
}

function crawlSummaries(reads: LinkRead[]): McpCrawlSummary[] {
  return reads.flatMap(({ site, crawl }) => {
    if (!site || !crawl) return [];
    const { origin, pathname } = site.session.start;
    return [{ link: site.link, url: `${origin}${pathname}`, ...site.stats }];
  });
}

export function builderAddress(given: string, instruction: string): McpApiAddress {
  const address = normalizeBaseUrl(given);
  return /^https?:\/\//.test(address) ? { given: address } : { hinted: addressInText(instruction) };
}

export function addressText(address: McpApiAddress): string {
  return address.given || address.hinted || "";
}

function libraryPages(sources: McpDocsSource[]): InventoryPage[] {
  const pages: InventoryPage[] = [];
  const seen = new Set<string>();
  sources.forEach((source, index) => {
    if (!("text" in source)) return;
    const label = `${sourceLabel(source.ref)} ${index + 1}`;
    for (const [at, page] of source.pages.entries()) {
      const url = page.url || source.link || `source:${index + 1}${source.pages.length > 1 ? `/${at + 1}` : ""}`;
      if (seen.has(url)) continue;
      seen.add(url);
      pages.push({ url, title: page.title || label, text: page.text, kind: "page" });
    }
  });
  return pages;
}

export function discoveryUrls(emptyPages: McpInventory["emptyPages"], everything: boolean): string[] {
  return emptyPages.filter((entry) => !entry.examined && (everything || entry.signal)).map((entry) => entry.url);
}

export function markExamined(emptyPages: McpInventory["emptyPages"], urls: string[]): void {
  const done = new Set(urls);
  for (const entry of emptyPages) if (done.has(entry.url)) entry.examined = true;
}

export async function draftMcpServer(raw: unknown, uploads: McpBuilderUpload[] = []): Promise<McpDraft> {
  await requireMcpManager();
  const input = parse(builderDraftSchema, raw);
  if (!input.links.length && !input.docs && !uploads.length) throw new Error("VALIDATION");
  const files = readUploads(uploads);
  const address = builderAddress(input.address, input.instruction);
  const pasted = docsLink(input.docs);
  const started = Date.now();
  const deadline = started + DRAFT_TIME_MS;
  const budget = crawlBudget(started);
  const reads = await Promise.all(input.links.map((link, index) => readLink(link, index, `#/links/${index}`, budget)));
  if (pasted) {
    reads.push(
      await readLink({ url: pasted, internal: false, crawl: true, auth: "none", name: "", secret: "" }, input.links.length, "#/docs", budget),
    );
  }
  const typed: McpDocsSource[] = input.docs && !pasted ? [textSource({ kind: "text", name: "" }, input.docs, "")] : [];
  const sources = [...reads.flatMap((read) => read.sources), ...typed, ...files];
  const crawls = crawlSummaries(reads);
  for (const crawl of crawls) {
    logger.info("mcp.builder_crawl", {
      link: crawl.link,
      pages: crawl.pages,
      skipped: crawl.skipped,
      failed: crawl.failed,
      truncated: crawl.truncated ?? "",
    });
  }
  const specSources = sources.flatMap((source) => {
    if (!("text" in source)) return [];
    const document = readApiDocument(source.text);
    return document ? [{ source, document }] : [];
  });
  const specs = specSources.map(({ source, document }, index) => ({ url: source.link || `spec:${index + 1}`, document }));
  const textSources = sources.filter((source) => !specSources.some((spec) => spec.source === source));
  const attachments = textSources.flatMap((source, index) =>
    "part" in source ? [{ type: "text", text: `Source ${index + 1}: ${sourceLabel(source.ref)} (attached file)` }, source.part] : [],
  );
  const pages = libraryPages(textSources);
  const sites = reads.flatMap((read) => (read.site && read.crawl ? [read.site] : []));
  const library = memoryDocsLibrary(
    pages.map(({ url, title, text }) => ({ url, title, text })),
    sitePageFetcher(sites),
  );
  const imported = specs.length ? await importSpecs(specs, input.template, input.instruction, address, MAX_HOSTED_TOOLS) : null;
  if (specs.length && !imported && !pages.length && !attachments.length) throw new Error("MCP_BUILDER_EMPTY");
  const collector = inventoryCollector();
  for (const spec of specs) if (imported?.used.includes(spec.url)) collector.addSpec(spec);
  for (const page of pages) collector.addPage(page, endpointHints(page.text, page.url));
  const inventory = collector.finish(addressText(address));
  const state: McpCoverageState = { server: null, tools: [], operations: inventory.operations, extraTools: [], passes: 0 };
  if (imported) applySpecImport(state, imported, input.template, inventory.basePath);
  const needsModel = state.operations.some((operation) => operation.status === "pending") || !imported;
  if (needsModel) {
    const alias = await requireBuilderAlias();
    const ask = builderComplete(alias);
    const reviewer = await builderJevAlias(alias);
    try {
      const urls = discoveryUrls(inventory.emptyPages, !state.operations.length);
      if (urls.length || attachments.length) {
        await discoverOperations({
          library,
          urls,
          attachments,
          instruction: input.instruction,
          complete: ask,
          deadline,
          onBatch: async (done, found) => {
            markExamined(inventory.emptyPages, done);
            state.operations.push(...addDiscovered(state.operations, found, inventory.basePath));
            return true;
          },
        });
      }
      await draftCoverage(
        {
          instruction: input.instruction,
          template: input.template,
          library,
          state,
          limit: MAX_HOSTED_TOOLS,
          address: addressText(address),
          basePath: inventory.basePath,
          attachments,
          deadline,
          contextOf: operationContextReader(library, state.operations),
          checkpoint: async () => true,
          review: {
            rounds: IN_REQUEST_REVIEW_ROUNDS,
            model: reviewer,
            jev: reviewer === alias ? ask : builderComplete(reviewer),
            jevUntil: deadline - JEV_RESERVE_MS,
          },
        },
        ask,
      );
    } catch (err) {
      throw draftFailure(err, attachments.length > 0);
    }
    finishPending(state.operations, "budget");
  }
  const coverage = coverageOf(state, inventory);
  logger.info("mcp.builder_drafted", { passes: state.passes, tools: state.tools.length, ...coverageCounts(state.operations) });
  const refOf = (url: string) => specSources[specs.findIndex((spec) => spec.url === url)]?.source.ref ?? null;
  const importedFrom = imported?.used[0] ? refOf(imported.used[0]) : null;
  const unused = (imported?.unused ?? []).flatMap((url) => refOf(url) ?? []);
  return { ...draftFromState(state, coverage, { address, importedFrom, crawls: crawlSummaries(reads) }), unused };
}
