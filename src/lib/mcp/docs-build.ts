import "server-only";
import { randomBytes } from "node:crypto";
import { writeAudit } from "@/lib/audit";
import db from "@/lib/db/prisma";
import type { JsonValue } from "@/lib/db/types";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { normalizeBaseUrl, rebaseTools } from "@/lib/mcp/base-url";
import { coverageCounts, discoverOperations, draftCoverage, fatalModelError, isRedraft, type CoverageReview } from "@/lib/mcp/builder-agent";
import {
  addressText,
  applySpecImport,
  builderAddress,
  builderComplete,
  coverageOf,
  discoveryUrls,
  docsEmbedder,
  draftFailure,
  draftFromState,
  importSpecs,
  builderJevAlias,
  markExamined,
  requireBuilderAlias,
  uploadPages,
} from "@/lib/mcp/builder";
import { endpointHints } from "@/lib/mcp/docs-content";
import { crawlDocsLibrary, indexCrawlPages, operationContextReader } from "@/lib/mcp/docs-index";
import {
  addDiscovered,
  inventoryCollector,
  operationKey,
  operationKeyOf,
  specOperationName,
  toolKey,
  withoutOperationName,
} from "@/lib/mcp/docs-inventory";
import { budgetedComplete, emptyUsage, isBudgetError } from "@/lib/mcp/build-budget";
import { cancelCrawl, crawlDocsStored, crawlStatus, listCrawlPages, purgedAtOf, recrawl, retryFailed, startCrawl } from "@/lib/mcp/docs-job";
import { docsLink } from "@/lib/mcp/docs-source";
import { hostedSpec, toolSpecOf } from "@/lib/mcp/hosted";
import { readApiDocument, type ApiDocuments } from "@/lib/mcp/openapi";
import { requireMcpManager } from "@/lib/mcp/scope";
import { loadRow } from "@/lib/mcp/server-view";
import { createHostedMcpServer, presentMcpServer } from "@/lib/mcp/servers";
import { forgetUpstream } from "@/lib/mcp/upstream";
import { MAX_HOSTED_TOOLS, hostedSpecFieldsSchema } from "@/schemas/mcp";
import {
  DEFAULT_BUILD_BUDGET,
  DEFAULT_REVIEW_ROUNDS,
  MAX_BUILD_BUDGET,
  MAX_REVIEW_ROUNDS,
  MIN_BUILD_BUDGET,
  MIN_REVIEW_ROUNDS,
  buildExtendSchema,
  buildRefSchema,
  buildRetrySchema,
  buildReuseSchema,
  buildServerSchema,
  buildStartSchema,
} from "@/schemas/mcp-build";
import type { AuthenticatedSession } from "@/types/auth";
import type { JsonMap } from "@/types/gateway";
import type {
  HostedTool,
  McpBuilderComplete,
  McpBuilderTemplate,
  McpBuilderUpload,
  McpDocsSourceRef,
  McpDraftServer,
  McpToolAction,
} from "@/types/mcp";
import type {
  McpBuildBudget,
  McpBuildDraftState,
  McpSpecExtras,
  McpBuildInput,
  McpBuildReviewInput,
  McpBuildProgress,
  McpBuildStatus,
  McpBuildView,
  McpCoverageState,
  McpInventory,
  McpOperation,
  McpReviewLedger,
} from "@/types/mcp-build";
import type { McpDocsManualPage } from "@/types/mcp-docs";

export const BUILD_LEASE_MS = 5 * 60_000;
export const BUILD_SLICE_MS = 10 * 60_000;
export const MAX_BUILD_ATTEMPTS = 3;

const CONCURRENCY = 2;
const RETRY_DELAY_MS = 2 * 60_000;
const ERROR_CHARS = 500;
const FAILURE_PAGES = 50;
const PAGE_BATCH = 50;
const REUSE_CANDIDATES = 10;
const ACTIVE: McpBuildStatus[] = ["queued", "indexing", "drafting"];
const OPEN: McpBuildStatus[] = ["waiting", ...ACTIVE];
const BUILD_STATUSES = new Set<McpBuildStatus>(["waiting", "queued", "indexing", "drafting", "done", "failed", "cancelled"]);
const CRAWL_FINISHED = new Set(["done", "failed", "cancelled"]);
const TEMPLATES = new Set<McpBuilderTemplate>(["readonly", "writes", "full", "custom"]);
const STATE_KEY = Symbol.for("llmhub.mcp.docs-builds");

type BuildRow = NonNullable<Awaited<ReturnType<typeof buildRow>>>;

type Persist = {
  status?: McpBuildStatus;
  progress?: McpBuildProgress;
  inventory?: McpInventory;
  state?: McpBuildDraftState;
  error?: string;
  finishedAt?: Date | null;
};

function buildRow(id: string) {
  return db.orm.public.McpDocsBuild.where({ id }).first();
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function statusOf(value: string): McpBuildStatus {
  return BUILD_STATUSES.has(value as McpBuildStatus) ? (value as McpBuildStatus) : "failed";
}

function limitOf(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback;
}

function budgetOf(value: unknown): McpBuildBudget {
  const record = asObject(value) ?? {};
  return {
    modelCalls: limitOf(record.modelCalls, DEFAULT_BUILD_BUDGET.modelCalls, MIN_BUILD_BUDGET.modelCalls, MAX_BUILD_BUDGET.modelCalls),
    inputTokens: limitOf(record.inputTokens, DEFAULT_BUILD_BUDGET.inputTokens, MIN_BUILD_BUDGET.inputTokens, MAX_BUILD_BUDGET.inputTokens),
  };
}

function inputOf(value: unknown): McpBuildInput {
  const record = asObject(value) ?? {};
  const template = TEMPLATES.has(record.template as McpBuilderTemplate) ? (record.template as McpBuilderTemplate) : "custom";
  return {
    template,
    instruction: typeof record.instruction === "string" ? record.instruction : "",
    address: typeof record.address === "string" ? record.address : "",
    budget: budgetOf(record.budget),
    review: reviewOf(record.review),
  };
}

function reviewOf(value: unknown): McpBuildReviewInput {
  const record = asObject(value) ?? {};
  return {
    enabled: record.enabled !== false,
    rounds: limitOf(record.rounds, DEFAULT_REVIEW_ROUNDS, MIN_REVIEW_ROUNDS, MAX_REVIEW_ROUNDS),
  };
}

export function emptyProgress(): McpBuildProgress {
  return { phase: "crawl", done: 0, total: 0, chunks: 0, discoverQueue: [], discovered: 0, attempts: 0, usage: emptyUsage() };
}

function progressOf(value: unknown): McpBuildProgress {
  const record = asObject(value);
  if (!record) return emptyProgress();
  return { ...emptyProgress(), ...(record as Partial<McpBuildProgress>), usage: { ...emptyUsage(), ...(asObject(record.usage) ?? {}) } };
}

function inventoryOf(value: unknown): McpInventory | null {
  const record = asObject(value);
  if (!record || !Array.isArray(record.operations)) return null;
  return {
    operations: record.operations as McpOperation[],
    emptyPages: Array.isArray(record.emptyPages) ? (record.emptyPages as McpInventory["emptyPages"]) : [],
    basePath: typeof record.basePath === "string" ? record.basePath : "",
    specs: Array.isArray(record.specs) ? (record.specs as string[]) : [],
  };
}

function ledgerOf(value: unknown): McpReviewLedger | null {
  const record = asObject(value);
  if (!record) return null;
  return {
    enabled: record.enabled !== false,
    model: typeof record.model === "string" ? record.model : "",
    categories: (asObject(record.categories) ?? {}) as McpReviewLedger["categories"],
    fixes: (asObject(record.fixes) ?? {}) as McpReviewLedger["fixes"],
  };
}

function stateOf(value: unknown): McpBuildDraftState {
  const record = asObject(value) ?? {};
  const review = ledgerOf(record.review);
  return {
    server: (asObject(record.server) as McpDraftServer | null) ?? null,
    tools: hostedSpec({ tools: record.tools }).tools,
    extraTools: Array.isArray(record.extraTools) ? (record.extraTools as string[]) : [],
    passes: typeof record.passes === "number" ? record.passes : 0,
    ...(review ? { review } : {}),
    ...extrasOf(record.extras),
  };
}

function extrasOf(value: unknown): { extras?: McpSpecExtras } {
  const parsed = hostedSpecFieldsSchema.safeParse(value);
  if (!parsed.success) return {};
  const extras: McpSpecExtras = {
    ...(parsed.data.headers ? { headers: parsed.data.headers } : {}),
    ...(parsed.data.session ? { session: parsed.data.session } : {}),
  };
  return Object.keys(extras).length ? { extras } : {};
}

function serverExtras(extras: McpSpecExtras | undefined, authType: unknown): McpSpecExtras {
  if (!extras) return {};
  return {
    ...(extras.headers ? { headers: extras.headers } : {}),
    ...(extras.session && authType === "basic" ? { session: extras.session } : {}),
  };
}

function json(value: unknown): JsonValue {
  return value as JsonValue;
}

function persistData(data: Persist): Record<string, unknown> {
  return {
    ...(data.status ? { status: data.status } : {}),
    ...(data.progress ? { progress: json(data.progress) } : {}),
    ...(data.inventory ? { inventory: json(data.inventory) } : {}),
    ...(data.state ? { draft: json(data.state) } : {}),
    ...(data.error !== undefined ? { error: data.error.slice(0, ERROR_CHARS) } : {}),
    ...(data.finishedAt !== undefined ? { finishedAt: data.finishedAt } : {}),
  };
}

function actorOf(row: Pick<BuildRow, "createdById">) {
  return { userId: row.createdById };
}

async function ownedBuild(session: AuthenticatedSession, id: string): Promise<BuildRow> {
  const row = await db.orm.public.McpDocsBuild.where({ id, createdById: session.user.id }).first();
  if (!row) throw new Error("NOT_FOUND");
  return row;
}

async function serverName(serverId: string | null): Promise<string> {
  if (!serverId) return "";
  const row = await db.orm.public.McpServer.where({ id: serverId }).select("name").first();
  return row?.name ?? "";
}

function draftOfRow(row: BuildRow, inventory: McpInventory | null, state: McpBuildDraftState) {
  if (statusOf(row.status) !== "done" || !inventory || !state.server || !state.tools.length) return null;
  const full: McpCoverageState = { ...state, operations: inventory.operations };
  const input = inputOf(row.input);
  const spec = inventory.specs[0];
  const importedFrom: McpDocsSourceRef | null = spec && URL.canParse(spec) ? { kind: "link", name: new URL(spec).host } : null;
  try {
    return draftFromState(full, coverageOf(full, inventory), {
      address: builderAddress(input.address, input.instruction),
      importedFrom,
      crawls: [],
    });
  } catch {
    return null;
  }
}

export async function buildView(row: BuildRow, detail: boolean): Promise<McpBuildView> {
  const actor = actorOf(row);
  const crawl = await crawlStatus(row.crawlId, actor);
  const docsStored = Boolean(crawl && !crawl.purgedAt);
  const failed =
    docsStored && crawl && crawl.stats.failed > 0 ? await listCrawlPages(row.crawlId, actor, { status: "failed", limit: FAILURE_PAGES }) : null;
  const inventory = inventoryOf(row.inventory);
  const state = stateOf(row.draft);
  const progress = progressOf(row.progress);
  const full = inventory ? coverageOf({ ...state, operations: inventory.operations }, inventory) : null;
  const coverage = full && !detail ? { ...full, operations: [], emptyPages: [] } : full;
  return {
    id: row.id,
    crawlId: row.crawlId,
    serverId: row.serverId ?? null,
    serverName: await serverName(row.serverId ?? null),
    status: statusOf(row.status),
    error: row.error,
    attempts: progress.attempts,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    input: inputOf(row.input),
    crawl,
    docsStored,
    failures: failed?.pages ?? [],
    progress: { ...progress, discoverQueue: [] },
    coverage,
    draft: detail ? draftOfRow(row, inventory, state) : null,
  };
}

async function createBuild(session: AuthenticatedSession, crawlId: string, input: McpBuildInput, serverId: string | null): Promise<BuildRow> {
  const created = await db.orm.public.McpDocsBuild.create({
    crawlId,
    createdById: session.user.id,
    serverId,
    status: "waiting",
    input: json(input),
    progress: json(emptyProgress()),
  });
  kickDocsBuilds();
  return created;
}

async function hostedServer(serverId: string) {
  const row = await loadRow(serverId);
  if (row.kind !== "hosted") throw new Error("VALIDATION");
  return row;
}

export async function startMcpBuild(raw: unknown, uploads: McpBuilderUpload[] = []): Promise<{ build: McpBuildView }> {
  const session = await requireMcpManager();
  const parsed = buildStartSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const input = parsed.data;
  if (input.serverId) await hostedServer(input.serverId);
  const pasted = docsLink(input.docs);
  const links = [
    ...input.links,
    ...(pasted ? [{ url: pasted, internal: false, crawl: true, auth: "none" as const, name: "", secret: "" }] : []),
  ];
  const pages: McpDocsManualPage[] = [...(await uploadPages(uploads))];
  if (input.docs && !pasted) pages.push({ name: "pasted", kind: "page", text: input.docs });
  if (!links.length && !pages.length) throw new Error("VALIDATION");
  const crawlId = await startCrawl({ links, pages, serverId: input.serverId }, { userId: session.user.id });
  const build = await createBuild(
    session,
    crawlId,
    {
      template: input.template,
      instruction: input.instruction,
      address: input.address,
      budget: budgetOf(input.budget),
      review: reviewOf(input.review),
    },
    input.serverId,
  );
  logger.info("mcp.docs_build_started", { buildId: build.id, crawlId, links: links.length, pages: pages.length });
  return { build: await buildView(build, false) };
}

export async function reuseMcpBuildDocs(raw: unknown): Promise<{ build: McpBuildView }> {
  const session = await requireMcpManager();
  const parsed = buildReuseSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const server = await hostedServer(parsed.data.serverId);
  const crawls = await db.orm.public.McpDocsCrawl.where({ serverId: server.id, createdById: session.user.id })
    .where((row) => row.status.in(["done", "queued", "running"]))
    .orderBy((row) => row.createdAt.desc())
    .select("id", "stats")
    .limit(REUSE_CANDIDATES)
    .all();
  if (!crawls.length) throw new Error("NOT_FOUND");
  const crawl = crawls.find((row) => !purgedAtOf(row));
  if (!crawl) throw new Error("MCP_DOCS_PURGED");
  const build = await createBuild(
    session,
    crawl.id,
    {
      template: parsed.data.template,
      instruction: parsed.data.instruction,
      address: server.url,
      budget: budgetOf(parsed.data.budget),
      review: reviewOf(parsed.data.review),
    },
    server.id,
  );
  return { build: await buildView(build, false) };
}

async function promoteWaiting(row: BuildRow): Promise<BuildRow> {
  if (statusOf(row.status) !== "waiting") return row;
  const crawl = await db.orm.public.McpDocsCrawl.where({ id: row.crawlId }).select("status").first();
  if (crawl && !CRAWL_FINISHED.has(crawl.status)) return row;
  const moved = await db.orm.public.McpDocsBuild.where({ id: row.id, status: "waiting" }).updateAndCount({ status: "queued" });
  if (moved) kickDocsBuilds();
  return (await buildRow(row.id)) ?? row;
}

export async function loadMcpBuild(raw: unknown): Promise<{ build: McpBuildView }> {
  const session = await requireMcpManager();
  const parsed = buildRefSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const row = await promoteWaiting(await ownedBuild(session, parsed.data.id));
  const status = statusOf(row.status);
  return { build: await buildView(row, !OPEN.includes(status)) };
}

export async function latestMcpBuild(): Promise<{ build: McpBuildView | null }> {
  const session = await requireMcpManager();
  const row = await db.orm.public.McpDocsBuild.where({ createdById: session.user.id, serverId: null })
    .orderBy((build) => build.createdAt.desc())
    .first();
  if (!row) return { build: null };
  const fresh = await promoteWaiting(row);
  return { build: await buildView(fresh, !OPEN.includes(statusOf(fresh.status))) };
}

export async function cancelMcpBuild(raw: unknown): Promise<{ build: McpBuildView }> {
  const session = await requireMcpManager();
  const parsed = buildRefSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const row = await ownedBuild(session, parsed.data.id);
  await db.orm.public.McpDocsBuild.where({ id: row.id })
    .where((build) => build.status.in(OPEN))
    .updateAndCount({ status: "cancelled", finishedAt: new Date(), leaseUntil: null, leaseToken: "" });
  await cancelCrawl(row.crawlId, actorOf(row));
  return { build: await buildView((await buildRow(row.id)) ?? row, true) };
}

function reopenData(progress: McpBuildProgress): Record<string, unknown> {
  return { finishedAt: null, error: "", leaseUntil: null, leaseToken: "", progress: json({ ...progress, attempts: 0, usage: emptyUsage() }) };
}

async function assertDocsStored(row: Pick<BuildRow, "crawlId">): Promise<void> {
  if (!(await crawlDocsStored(row.crawlId))) throw new Error("MCP_DOCS_PURGED");
}

export async function retryMcpBuildPages(raw: unknown): Promise<{ build: McpBuildView }> {
  const session = await requireMcpManager();
  const parsed = buildRefSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const row = await ownedBuild(session, parsed.data.id);
  if (OPEN.includes(statusOf(row.status)) && statusOf(row.status) !== "waiting") throw new Error("MCP_BUILD_BUSY");
  await assertDocsStored(row);
  const crawl = await retryFailed(row.crawlId, actorOf(row));
  if (!crawl) throw new Error("NOT_FOUND");
  await db.orm.public.McpDocsBuild.where({ id: row.id }).updateAndCount({
    status: "waiting",
    ...reopenData({ ...progressOf(row.progress), phase: "crawl" }),
  });
  kickDocsBuilds();
  return { build: await buildView((await buildRow(row.id)) ?? row, false) };
}

export async function retryMcpBuildOperations(raw: unknown): Promise<{ build: McpBuildView }> {
  const session = await requireMcpManager();
  const parsed = buildRetrySchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const row = await ownedBuild(session, parsed.data.id);
  if (OPEN.includes(statusOf(row.status))) throw new Error("MCP_BUILD_BUSY");
  const inventory = inventoryOf(row.inventory);
  if (!inventory) throw new Error("VALIDATION");
  await assertDocsStored(row);
  const progress = progressOf(row.progress);
  const input = parsed.data.budget ? { ...inputOf(row.input), budget: budgetOf(parsed.data.budget) } : null;
  let reopened = 0;
  for (const operation of inventory.operations) {
    if (operation.status === "covered" && operation.review?.status === "unresolved" && operation.tool) {
      Object.assign(operation, { status: "pending", review: { ...operation.review, rounds: 0 } });
      reopened += 1;
      continue;
    }
    if (operation.status !== "failed") continue;
    Object.assign(operation, { status: "pending", code: "", reason: "", attempts: 0 });
    reopened += 1;
  }
  if (!reopened && !progress.discoverQueue.length) return { build: await buildView(row, true) };
  await db.orm.public.McpDocsBuild.where({ id: row.id }).updateAndCount({
    status: "queued",
    inventory: json(inventory),
    ...(input ? { input: json(input) } : {}),
    ...reopenData({ ...progress, phase: progress.discoverQueue.length ? "discover" : "draft" }),
  });
  kickDocsBuilds();
  return { build: await buildView((await buildRow(row.id)) ?? row, false) };
}

export async function recrawlMcpBuild(raw: unknown): Promise<{ build: McpBuildView }> {
  const session = await requireMcpManager();
  const parsed = buildRefSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const row = await ownedBuild(session, parsed.data.id);
  const crawlId = await recrawl(row.crawlId, actorOf(row));
  if (!crawlId) throw new Error("NOT_FOUND");
  await db.orm.public.McpDocsBuild.where({ id: row.id })
    .where((build) => build.status.in(OPEN))
    .updateAndCount({ status: "cancelled", finishedAt: new Date(), leaseUntil: null, leaseToken: "" });
  const build = await createBuild(session, crawlId, inputOf(row.input), row.serverId ?? null);
  return { build: await buildView(build, false) };
}

function chosenTools(state: McpBuildDraftState, names: string[], actions: Record<string, McpToolAction>, baseUrl: string): HostedTool[] {
  const wanted = new Set(names);
  const tools = state.tools.filter((tool) => wanted.has(tool.name)).map((tool) => ({ ...tool, action: actions[tool.name] ?? tool.action }));
  if (tools.length !== wanted.size) throw new Error("VALIDATION");
  return rebaseTools(baseUrl, tools);
}

export async function createServerFromBuild(raw: unknown) {
  const session = await requireMcpManager();
  const parsed = buildServerSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const { buildId, tools: names, actions, ...server } = parsed.data;
  const row = await ownedBuild(session, buildId);
  if (statusOf(row.status) !== "done" || row.serverId) throw new Error("VALIDATION");
  const baseUrl = normalizeBaseUrl(typeof server.baseUrl === "string" ? server.baseUrl : "");
  const state = stateOf(row.draft);
  const tools = chosenTools(state, names, actions, baseUrl);
  const created = await createHostedMcpServer({ ...serverExtras(state.extras, server.authType), ...server, tools });
  await db.orm.public.McpDocsCrawl.where({ id: row.crawlId, serverId: null }).updateAndCount({ serverId: created.server.id });
  await db.orm.public.McpDocsBuild.where({ id: row.id }).updateAndCount({ serverId: created.server.id });
  return created;
}

export async function extendServerFromBuild(raw: unknown) {
  const session = await requireMcpManager();
  const parsed = buildExtendSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const row = await ownedBuild(session, parsed.data.buildId);
  if (statusOf(row.status) !== "done" || !row.serverId) throw new Error("VALIDATION");
  const before = await hostedServer(row.serverId);
  const existing = hostedSpec(before.spec).tools;
  const added = chosenTools(stateOf(row.draft), parsed.data.tools, parsed.data.actions, before.url).filter(
    (tool) => !existing.some((known) => known.name === tool.name),
  );
  const tools = [...existing, ...added];
  if (tools.length > MAX_HOSTED_TOOLS) throw new Error("VALIDATION");
  const specJson = asObject(before.spec) ?? {};
  await db.orm.public.McpServer.where({ id: before.id }).updateAndCount({
    spec: json({ ...specJson, tools }),
    tools: json(tools.map(toolSpecOf)),
    refreshedAt: new Date(),
  });
  forgetUpstream(before.id);
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.update",
    objectType: "mcp_server",
    objectId: before.id,
    before: { tools: existing.length },
    after: { tools: tools.length, added: added.map((tool) => tool.name), buildId: row.id },
  });
  return { ...(await presentMcpServer(before.id)), added: added.length };
}

async function crawlSpecDocuments(crawlId: string): Promise<{ specs: { url: string; document: JsonMap }[]; documents: ApiDocuments }> {
  const pages = await db.orm.public.McpDocsPage.where({ crawlId, status: "indexed", kind: "spec" })
    .orderBy((page) => page.url.asc())
    .select("url", "text")
    .all();
  const documents = new Map<string, JsonMap | string>();
  const specs = pages.flatMap((page) => {
    const document = readApiDocument(page.text);
    documents.set(page.url, document ?? page.text);
    return document ? [{ url: page.url, document }] : [];
  });
  return { specs, documents };
}

async function collectInventory(
  row: BuildRow,
  previous: McpInventory | null,
  specs: { url: string; document: JsonMap }[],
): Promise<McpInventory> {
  const collector = inventoryCollector();
  for (const spec of specs) collector.addSpec(spec);
  let cursor = "";
  for (;;) {
    const batch = await db.orm.public.McpDocsPage.where({ crawlId: row.crawlId, status: "indexed" })
      .where((page, { fns }) => fns.and(page.kind.in(["page", "file"]), page.id.gt(cursor)))
      .orderBy((page) => page.id.asc())
      .limit(PAGE_BATCH)
      .select("id", "url", "title", "text", "kind")
      .all();
    if (!batch.length) break;
    for (const page of batch) collector.addPage(page, endpointHints(page.text, page.url));
    cursor = batch.at(-1)!.id;
  }
  const inventory = collector.finish(inputOf(row.input).address);
  if (!previous) return inventory;
  const known = new Map(previous.operations.map((operation) => [operationKey(operation.method, operation.path), operation]));
  for (const operation of inventory.operations) {
    const before = known.get(operationKey(operation.method, operation.path));
    if (before && (before.status !== "pending" || isRedraft(before))) {
      Object.assign(operation, {
        status: before.status,
        tool: before.tool,
        code: before.code,
        reason: before.reason,
        attempts: before.attempts,
        ...(before.review ? { review: before.review } : {}),
      });
    }
  }
  const examined = new Set(previous.emptyPages.filter((page) => page.examined).map((page) => page.url));
  for (const page of inventory.emptyPages) if (examined.has(page.url)) page.examined = true;
  const discovered = previous.operations.filter((operation) => operation.sources.every((source) => source.origin === "model"));
  inventory.operations.push(
    ...addDiscovered(
      inventory.operations,
      discovered.map((operation) => ({ ...operation, url: operation.sources[0]?.url ?? "" })),
      inventory.basePath,
    ).map((operation) => {
      const before = known.get(operationKey(operation.method, operation.path));
      return before
        ? {
            ...operation,
            status: before.status,
            tool: before.tool,
            code: before.code,
            reason: before.reason,
            attempts: before.attempts,
            ...(before.review ? { review: before.review } : {}),
          }
        : operation;
    }),
  );
  return inventory;
}

function markExisting(operations: McpOperation[], existing: HostedTool[], basePath: string, serverUrl: string): void {
  const serverBase = new URL(normalizeBaseUrl(serverUrl) || "http://invalid").pathname.replace(/\/+$/, "");
  const byKey = new Map<string, HostedTool[]>();
  for (const tool of existing) {
    const key = toolKey(tool, basePath, serverBase);
    byKey.set(key, [...(byKey.get(key) ?? []), tool]);
  }
  for (const operation of operations) {
    if (operation.status !== "pending") continue;
    const named = specOperationName(operation.path);
    const candidates =
      byKey.get(operationKeyOf({ method: operation.method, path: withoutOperationName(operation.path) }, basePath, serverBase)) ?? [];
    const tool = named ? candidates.find((entry) => entry.name === named) : candidates[0];
    if (tool) Object.assign(operation, { status: "covered", code: "existing", tool: tool.name });
  }
}

type RunContext = {
  row: BuildRow;
  token: string;
  sliceEnd: number;
  progress: McpBuildProgress;
};

async function save(ctx: RunContext, data: Persist): Promise<boolean> {
  const saved = await db.orm.public.McpDocsBuild.where({ id: ctx.row.id, leaseToken: ctx.token })
    .where((build) => build.status.in(ACTIVE))
    .updateAndCount({ ...persistData(data), leaseUntil: new Date(Date.now() + BUILD_LEASE_MS) });
  return saved === 1;
}

async function release(ctx: RunContext, data: Persist, delayMs = 0): Promise<void> {
  await db.orm.public.McpDocsBuild.where({ id: ctx.row.id, leaseToken: ctx.token })
    .where((build) => build.status.in(ACTIVE))
    .updateAndCount({ ...persistData(data), leaseUntil: delayMs ? new Date(Date.now() + delayMs) : null, leaseToken: "" });
}

async function settle(ctx: RunContext, status: McpBuildStatus, data: Persist = {}): Promise<void> {
  await release(ctx, { ...data, status, finishedAt: status === "waiting" ? null : new Date() });
}

async function indexPhase(ctx: RunContext): Promise<boolean> {
  ctx.progress.phase = "index";
  if (!(await save(ctx, { status: "indexing", progress: ctx.progress }))) return false;
  let alive = true;
  const result = await indexCrawlPages(ctx.row.crawlId, {
    embed: await docsEmbedder(),
    onProgress: async (progress) => {
      ctx.progress.done = progress.indexed;
      ctx.progress.total = progress.pages;
      ctx.progress.chunks = progress.chunks;
      alive = await save(ctx, { progress: ctx.progress });
      return alive;
    },
  });
  if (!alive) return false;
  ctx.progress.chunks = result.chunks;
  ctx.progress.phase = "inventory";
  return save(ctx, { progress: ctx.progress });
}

async function inventoryPhase(ctx: RunContext, complete: McpBuilderComplete): Promise<boolean> {
  const input = inputOf(ctx.row.input);
  const { specs, documents } = await crawlSpecDocuments(ctx.row.crawlId);
  const address = builderAddress(input.address, input.instruction);
  const imported = specs.length
    ? await importSpecs(specs, input.template, input.instruction, address, MAX_HOSTED_TOOLS, complete, documents)
    : null;
  const used = specs.filter((spec) => imported?.used.includes(spec.url));
  const inventory = await collectInventory(ctx.row, inventoryOf(ctx.row.inventory), used);
  const state = { ...stateOf(ctx.row.draft), operations: inventory.operations } satisfies McpCoverageState;
  if (ctx.row.serverId) {
    const server = await hostedServer(ctx.row.serverId);
    const existing = hostedSpec(server.spec).tools;
    if (!state.tools.length) state.tools = existing;
    markExisting(inventory.operations, existing, inventory.basePath, server.url);
  }
  if (imported) applySpecImport(state, imported, input.template, inventory.basePath);
  ctx.progress.discoverQueue = discoveryUrls(inventory.emptyPages, !inventory.operations.length);
  ctx.progress.phase = "discover";
  ctx.progress.total = inventory.operations.length;
  ctx.row = { ...ctx.row, inventory: json(inventory), draft: json(toDraftState(state)) };
  return save(ctx, { status: "drafting", progress: ctx.progress, inventory, state: toDraftState(state) });
}

function toDraftState(state: McpCoverageState): McpBuildDraftState {
  return {
    server: state.server,
    tools: state.tools,
    extraTools: state.extraTools,
    passes: state.passes,
    ...(state.review ? { review: state.review } : {}),
    ...(state.extras ? { extras: state.extras } : {}),
  };
}

function draftingPhase(operations: McpOperation[]): McpBuildProgress["phase"] {
  const pending = operations.filter((operation) => operation.status === "pending");
  return pending.length && pending.every(isRedraft) ? "review" : "draft";
}

async function discoverPhase(ctx: RunContext, complete: McpBuilderComplete): Promise<"done" | "paused" | "lost"> {
  const inventory = inventoryOf(ctx.row.inventory)!;
  const input = inputOf(ctx.row.input);
  const library = await crawlDocsLibrary(ctx.row.crawlId, await docsEmbedder());
  const server = ctx.row.serverId ? await hostedServer(ctx.row.serverId) : null;
  let alive = true;
  let exhausted = false;
  if (ctx.progress.discoverQueue.length) {
    await discoverOperations({
      library,
      urls: ctx.progress.discoverQueue,
      attachments: [],
      instruction: input.instruction,
      complete,
      deadline: ctx.sliceEnd,
      onBatch: async (done, found) => {
        markExamined(inventory.emptyPages, done);
        const added = addDiscovered(inventory.operations, found, inventory.basePath);
        if (server) markExisting(added, hostedSpec(server.spec).tools, inventory.basePath, server.url);
        inventory.operations.push(...added);
        ctx.progress.discovered += added.length;
        ctx.progress.discoverQueue = ctx.progress.discoverQueue.filter((url) => !done.includes(url));
        ctx.progress.total = inventory.operations.length;
        alive = await save(ctx, { progress: ctx.progress, inventory });
        return alive;
      },
    }).catch((err: unknown) => {
      if (!isBudgetError(err)) throw err;
      exhausted = true;
    });
  }
  ctx.row = { ...ctx.row, inventory: json(inventory) };
  if (!alive) return "lost";
  if (ctx.progress.discoverQueue.length && !exhausted) return "paused";
  ctx.progress.phase = "draft";
  return (await save(ctx, { progress: ctx.progress })) ? "done" : "lost";
}

async function draftPhase(ctx: RunContext, complete: McpBuilderComplete, review: CoverageReview): Promise<"done" | "paused" | "lost"> {
  const inventory = inventoryOf(ctx.row.inventory)!;
  const input = inputOf(ctx.row.input);
  const library = await crawlDocsLibrary(ctx.row.crawlId, await docsEmbedder());
  const state: McpCoverageState = { ...stateOf(ctx.row.draft), operations: inventory.operations };
  let alive = true;
  await draftCoverage(
    {
      instruction: input.instruction,
      template: input.template,
      library,
      state,
      limit: MAX_HOSTED_TOOLS,
      address: addressText(builderAddress(input.address, input.instruction)),
      basePath: inventory.basePath,
      attachments: [],
      deadline: ctx.sliceEnd,
      contextOf: operationContextReader(library, inventory.operations),
      review,
      checkpoint: async (current) => {
        const counts = coverageCounts(current.operations);
        ctx.progress.done = counts.total - counts.pending;
        ctx.progress.total = counts.total;
        ctx.progress.phase = draftingPhase(current.operations);
        alive = await save(ctx, {
          progress: ctx.progress,
          inventory: { ...inventory, operations: current.operations },
          state: toDraftState(current),
        });
        return alive && Date.now() < ctx.sliceEnd;
      },
    },
    complete,
  );
  ctx.row = { ...ctx.row, inventory: json(inventory), draft: json(toDraftState(state)) };
  if (!alive) return "lost";
  if (coverageCounts(state.operations).pending) return "paused";
  const exhausted = ctx.progress.usage.exhausted;
  if (!state.tools.length) {
    await settle(ctx, "failed", {
      error: exhausted ? "MCP_BUILDER_BUDGET" : "MCP_BUILDER_EMPTY",
      progress: ctx.progress,
      state: toDraftState(state),
      inventory,
    });
    return "lost";
  }
  if (!state.server) {
    await settle(ctx, "failed", {
      error: exhausted ? "MCP_BUILDER_BUDGET" : "MCP_BUILDER_DRAFT",
      progress: ctx.progress,
      state: toDraftState(state),
      inventory,
    });
    return "lost";
  }
  ctx.progress.phase = "done";
  await settle(ctx, "done", { progress: ctx.progress, state: toDraftState(state), inventory, error: "" });
  logger.info("mcp.docs_build_finished", {
    buildId: ctx.row.id,
    tools: state.tools.length,
    modelCalls: ctx.progress.usage.modelCalls,
    inputTokens: ctx.progress.usage.inputTokens,
    budgetExhausted: exhausted,
    ...coverageCounts(state.operations),
  });
  return "lost";
}

async function buildReview(
  settings: McpBuildReviewInput,
  alias: string,
  complete: McpBuilderComplete,
  usage: McpBuildProgress["usage"],
  budget: McpBuildBudget,
): Promise<CoverageReview> {
  if (!settings.enabled) return { rounds: settings.rounds, model: "", jev: null, jevUntil: 0 };
  const reviewer = await builderJevAlias(alias);
  const jev = reviewer === alias ? complete : budgetedComplete(builderComplete(reviewer), budget, usage);
  return { rounds: settings.rounds, model: reviewer, jev, jevUntil: Number.POSITIVE_INFINITY };
}

export async function runClaimedBuild(row: BuildRow, token: string, sliceMs = BUILD_SLICE_MS): Promise<void> {
  const ctx: RunContext = { row, token, sliceEnd: Date.now() + sliceMs, progress: progressOf(row.progress) };
  try {
    const crawl = await db.orm.public.McpDocsCrawl.where({ id: row.crawlId }).select("status", "error", "stats").first();
    if (!crawl) return settle(ctx, "failed", { error: "NOT_FOUND" });
    if (purgedAtOf(crawl)) return settle(ctx, "failed", { error: "MCP_DOCS_PURGED" });
    if (!CRAWL_FINISHED.has(crawl.status)) return settle(ctx, "waiting", { progress: { ...ctx.progress, phase: "crawl" } });
    const { count } = await db.orm.public.McpDocsPage.where({ crawlId: row.crawlId, status: "indexed" }).aggregate((aggregate) => ({
      count: aggregate.count(),
    }));
    if (!Number(count)) return settle(ctx, "failed", { error: crawl.error || "MCP_BUILDER_FETCH" });
    if (ctx.progress.phase === "crawl" || ctx.progress.phase === "index") {
      if (!(await indexPhase(ctx))) return;
    }
    const input = inputOf(row.input);
    const alias = await requireBuilderAlias();
    const complete = budgetedComplete(builderComplete(alias), input.budget, ctx.progress.usage);
    if (ctx.progress.phase === "inventory") {
      if (!(await inventoryPhase(ctx, complete))) return;
    }
    if (ctx.progress.phase === "discover") {
      const outcome = await discoverPhase(ctx, complete);
      if (outcome === "lost") return;
      if (outcome === "paused") return release(ctx, { progress: ctx.progress });
    }
    if (ctx.progress.phase === "draft" || ctx.progress.phase === "review") {
      const outcome = await draftPhase(ctx, complete, await buildReview(input.review, alias, complete, ctx.progress.usage, input.budget));
      if (outcome === "paused") return release(ctx, { progress: ctx.progress });
      return;
    }
    if (ctx.progress.phase === "done") return settle(ctx, "done", { progress: ctx.progress });
  } catch (err) {
    logger.warn("mcp.docs_build_failed", { buildId: row.id, ...errorFields(err) });
    const fatal = fatalModelError(err) || (err instanceof Error && /^MCP_BUILDER_/.test(err.message));
    const attempts = ctx.progress.attempts + 1;
    if (fatal || attempts >= MAX_BUILD_ATTEMPTS) {
      await settle(ctx, "failed", { error: draftFailure(err, false).message, progress: { ...ctx.progress, attempts } });
      return;
    }
    await release(ctx, { progress: { ...ctx.progress, attempts } }, RETRY_DELAY_MS * attempts);
  }
}

function claimable(now: Date) {
  return db.orm.public.McpDocsBuild.where((build, { fns }) =>
    fns.and(build.status.in(ACTIVE), fns.or(build.leaseUntil.isNull(), build.leaseUntil.lt(now))),
  );
}

async function promoteFinishedCrawls(): Promise<void> {
  const waiting = await db.orm.public.McpDocsBuild.where({ status: "waiting" }).select("id", "crawlId").limit(100).all();
  if (!waiting.length) return;
  const crawls = await db.orm.public.McpDocsCrawl.where((crawl) => crawl.id.in([...new Set(waiting.map((build) => build.crawlId))]))
    .select("id", "status")
    .all();
  const finished = new Set(crawls.filter((crawl) => CRAWL_FINISHED.has(crawl.status)).map((crawl) => crawl.id));
  const ready = waiting.filter((build) => finished.has(build.crawlId) || !crawls.some((crawl) => crawl.id === build.crawlId));
  if (!ready.length) return;
  await db.orm.public.McpDocsBuild.where({ status: "waiting" })
    .where((build) => build.id.in(ready.map((entry) => entry.id)))
    .updateAndCount({ status: "queued" });
}

async function claimNext(): Promise<{ row: BuildRow; token: string } | null> {
  for (let tries = 0; tries < 5; tries += 1) {
    const now = new Date();
    const next = await claimable(now)
      .orderBy((build) => build.updatedAt.asc())
      .select("id", "status", "leaseUntil")
      .first();
    if (!next) return null;
    const token = randomBytes(16).toString("hex");
    const claimed = await db.orm.public.McpDocsBuild.where({ id: next.id, status: next.status })
      .where((build) => (next.leaseUntil ? build.leaseUntil.eq(next.leaseUntil) : build.leaseUntil.isNull()))
      .updateAndCount({ leaseUntil: new Date(now.getTime() + BUILD_LEASE_MS), leaseToken: token });
    if (claimed !== 1) continue;
    await db.orm.public.McpDocsBuild.where({ id: next.id, startedAt: null }).updateAndCount({ startedAt: now });
    const row = await buildRow(next.id);
    if (row) return { row, token };
  }
  return null;
}

type BuildState = { running: number };

function buildState(): BuildState {
  const g = globalThis as unknown as Record<symbol, BuildState>;
  g[STATE_KEY] ??= { running: 0 };
  return g[STATE_KEY];
}

async function drain(): Promise<void> {
  const state = buildState();
  state.running += 1;
  try {
    for (;;) {
      await promoteFinishedCrawls();
      const claimed = await claimNext();
      if (!claimed) return;
      await runClaimedBuild(claimed.row, claimed.token);
    }
  } finally {
    state.running -= 1;
  }
}

export function kickDocsBuilds(): void {
  for (let slot = buildState().running; slot < CONCURRENCY; slot += 1) {
    void drain().catch((err) => {
      logger.error("mcp.docs_build_drain_failed", errorFields(err));
    });
  }
}

export async function runDueDocsBuilds(now = new Date()): Promise<number> {
  await promoteFinishedCrawls();
  const { count } = await claimable(now).aggregate((aggregate) => ({ count: aggregate.count() }));
  if (Number(count)) kickDocsBuilds();
  return Number(count);
}
