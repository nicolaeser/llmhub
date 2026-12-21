import { apiDocumentText } from "@/lib/mcp/api-formats/document-text";
import { normalizeBaseUrl } from "@/lib/mcp/base-url";
import { discoverOperations, draftCoverage, finishPending, type CoverageRun } from "@/lib/mcp/builder-agent";
import type { EvalExpected, EvalProduced } from "@/lib/mcp/builder-eval";
import { endpointHints, parseDocsHtml } from "@/lib/mcp/docs-content";
import { embeddedJson, specsIn } from "@/lib/mcp/docs-discovery";
import { memoryDocsLibrary, operationContextReader } from "@/lib/mcp/docs-index";
import { addDiscovered, inventoryCollector } from "@/lib/mcp/docs-inventory";
import { mergeTools } from "@/lib/mcp/hosted";
import { importOpenApi } from "@/lib/mcp/openapi";
import type { JsonMap } from "@/types/gateway";
import type { HostedTool, McpBuilderComplete, McpDocsPage } from "@/types/mcp";
import type { McpCoverageState, McpInventory, McpJevCategory, McpOperation } from "@/types/mcp-build";

export type EvalSource = { file: string; text: string; url: string };

export type EvalCase = {
  name: string;
  kind: "spec" | "docs";
  description: string;
  address: string;
  sources: EvalSource[];
  expected: EvalExpected;
};

export type EvalImport = EvalProduced & { documents: number; formats: string[] };

const MAX_EVAL_TOOLS = 1_000;
const DRAFT_TIME_MS = 600_000;

export function evalSpecDocuments(sources: EvalSource[]): { url: string; document: JsonMap; format: string }[] {
  return sources.flatMap((source) => {
    const read = apiDocumentText(source.text, source.url);
    if (read) return [{ url: source.url, document: read.document, format: read.format }];
    return embeddedJson(source.text).flatMap((value) =>
      specsIn(value, source.file).map((spec) => ({ url: source.url, document: spec.document, format: spec.converted ? "embedded" : "openapi" })),
    );
  });
}

export function importEvalSpecs(sources: EvalSource[], address = ""): EvalImport {
  const documents = evalSpecDocuments(sources);
  let server: EvalProduced["server"] = null;
  let tools: HostedTool[] = [];
  for (const { url, document } of documents) {
    const imported = importOpenApi(document, url, address ? { given: address } : {});
    if (!imported.tools.length) continue;
    if (server && normalizeBaseUrl(imported.server.baseUrl) !== normalizeBaseUrl(server.baseUrl)) continue;
    server ??= {
      baseUrl: imported.server.baseUrl,
      authType: imported.server.authType,
      authHeader: imported.server.authHeader,
      headers: imported.spec?.headers,
    };
    tools = mergeTools(tools, imported.tools, MAX_EVAL_TOOLS);
  }
  return { server, tools, documents: documents.length, formats: [...new Set(documents.map((entry) => entry.format))] };
}

export function evalDocsPages(sources: EvalSource[]): McpDocsPage[] {
  return sources.map((source) => {
    if (/\.html?$/i.test(source.file) || /^\s*</.test(source.text)) {
      const parsed = parseDocsHtml(source.text, new URL(source.url));
      return { url: source.url, title: parsed.title, text: parsed.markdown };
    }
    return { url: source.url, title: source.file, text: source.text };
  });
}

export function evalInventory(pages: McpDocsPage[], address = ""): McpInventory {
  const collector = inventoryCollector();
  for (const page of pages) collector.addPage({ ...page, kind: "page" }, endpointHints(page.text, page.url));
  return collector.finish(address);
}

export function inventoryProduced(inventory: McpInventory, baseUrl: string): EvalProduced {
  const tools: HostedTool[] = inventory.operations.map((operation, index) => {
    const properties: JsonMap = {};
    for (const match of operation.path.matchAll(/\{([^{}]+)\}/g)) properties[match[1]!] = { type: "string" };
    return {
      name: `operation_${index + 1}`,
      title: operation.title,
      description: "",
      action: operation.method === "GET" ? "read" : operation.method === "DELETE" ? "delete" : "write",
      method: operation.method,
      path: `${inventory.basePath}${operation.path}`,
      query: [],
      inputSchema: { type: "object", properties },
    };
  });
  return { server: baseUrl ? { baseUrl, authType: "none" } : null, tools };
}

export type EvalReviewOptions = { complete: McpBuilderComplete; model: string; rounds: number };

export type EvalReviewCounts = {
  passed: number;
  fixed: number;
  unresolved: number;
  unreviewed: number;
  categories: Partial<Record<McpJevCategory, number>>;
};

export type EvalDrafted = EvalProduced & { review: EvalReviewCounts | null };

function reviewCounts(operations: McpOperation[]): EvalReviewCounts {
  const counts: EvalReviewCounts = { passed: 0, fixed: 0, unresolved: 0, unreviewed: 0, categories: {} };
  for (const operation of operations) {
    if (!operation.review) continue;
    counts[operation.review.status] += 1;
    for (const issue of operation.review.issues) counts.categories[issue.category] = (counts.categories[issue.category] ?? 0) + 1;
  }
  return counts;
}

export async function draftEvalDocs(
  pages: McpDocsPage[],
  address: string,
  complete: McpBuilderComplete,
  instruction = "",
  review: EvalReviewOptions | null = null,
): Promise<EvalDrafted> {
  const library = memoryDocsLibrary(pages);
  const inventory = evalInventory(pages, address);
  const state: McpCoverageState = { server: null, tools: [], operations: inventory.operations, extraTools: [], passes: 0 };
  const deadline = Date.now() + DRAFT_TIME_MS;
  const urls = inventory.emptyPages.map((page) => page.url);
  if (urls.length) {
    await discoverOperations({
      library,
      urls,
      attachments: [],
      instruction,
      complete,
      deadline,
      onBatch: async (_done, found) => {
        state.operations.push(...addDiscovered(state.operations, found, inventory.basePath));
        return true;
      },
    });
  }
  const run = {
    instruction,
    template: "full",
    library,
    state,
    limit: MAX_EVAL_TOOLS,
    address,
    basePath: inventory.basePath,
    attachments: [],
    deadline,
    contextOf: operationContextReader(library, state.operations),
    checkpoint: async () => true,
    ...(review ? { review: { rounds: review.rounds, model: review.model, jev: review.complete, jevUntil: deadline } } : {}),
  } as CoverageRun;
  const drafted = await draftCoverage(run, complete);
  finishPending(drafted.operations, "budget");
  const server = drafted.server;
  return {
    server: server ? { baseUrl: server.baseUrl, authType: server.authType, authHeader: server.authHeader } : null,
    tools: drafted.tools,
    review: review ? reviewCounts(drafted.operations) : null,
  };
}
