import assert from "node:assert/strict";
import { test } from "bun:test";
import { budgetedComplete, emptyUsage } from "@/lib/mcp/build-budget";
import { BATCH_SYSTEM, draftCoverage, type CoverageRun } from "@/lib/mcp/builder-agent";
import { DRAFT_RESPONSE_FORMAT } from "@/lib/mcp/builder-ir";
import { JEV_RESPONSE_FORMAT, emptyLedger, lessonsOf, readJevAnswer, recordIssues, reviewLessons } from "@/lib/mcp/builder-judge";
import { coverageOf } from "@/lib/mcp/builder";
import { endpointHints } from "@/lib/mcp/docs-content";
import { memoryDocsLibrary, operationContextReader } from "@/lib/mcp/docs-index";
import { buildInventory } from "@/lib/mcp/docs-inventory";
import type { JsonMap } from "@/types/gateway";
import type { HostedTool, McpBuilderCallOptions, McpBuilderComplete, McpBuilderTurn } from "@/types/mcp";
import type { McpCoverageState, McpInventory, McpJevIssue } from "@/types/mcp-build";

const BASE = "https://api.pets.test/v1";
const DOCS_URL = "https://docs.pets.test/reference";

const DOCS = `# Pets API

## List pets {#list-pets}

GET /v1/pets

Query parameters: limit (integer) is the page size, sent in the query string.

## Get a pet {#get-pet}

GET /v1/pets/{petId}

Path parameter petId is the pet id.

## Delete a pet {#delete-pet}

DELETE /v1/pets/{petId}

Removes the pet.`;

const SERVER = { name: "Pets", description: "Pet API", baseUrl: BASE, internal: false, authType: "bearer", authHeader: "", notes: "" };

type Listed = { id: string; method: string; path: string };

type Call = { system: string; prompt: string; options: McpBuilderCallOptions | undefined };

function pages() {
  return [{ url: DOCS_URL, title: "Pets API", text: DOCS, kind: "page" }];
}

function inventoryOf(): McpInventory {
  return buildInventory({ pages: pages(), hints: endpointHints(DOCS, DOCS_URL), specs: [], address: BASE });
}

function stateOf(inventory: McpInventory): McpCoverageState {
  return { server: null, tools: [], operations: inventory.operations, extraTools: [], passes: 0 };
}

function runOf(state: McpCoverageState, inventory: McpInventory, review: CoverageRun["review"]): CoverageRun {
  const library = memoryDocsLibrary(pages().map(({ url, title, text }) => ({ url, title, text })));
  return {
    instruction: "Build every operation.",
    template: "full",
    library,
    state,
    limit: 1000,
    address: BASE,
    basePath: inventory.basePath,
    attachments: [],
    deadline: Date.now() + 60_000,
    contextOf: operationContextReader(library, inventory.operations),
    checkpoint: async () => true,
    review,
  };
}

function turn(text: string): McpBuilderTurn {
  return { message: {}, text, cut: false, calls: [], toolsAccepted: false };
}

function textOf(message: JsonMap | undefined): string {
  return typeof message?.content === "string" ? message.content : "";
}

function listed(prompt: string): Listed[] {
  return [...prompt.matchAll(/^### (op\d+): (GET|POST|PUT|PATCH|DELETE) (\S+)/gm)].map((match) => ({
    id: match[1]!,
    method: match[2]!,
    path: match[3]!,
  }));
}

function toolsInReview(prompt: string): { id: string; tool: HostedTool }[] {
  return prompt.split("\n\n---\n\n").flatMap((block) => {
    const id = /^### (op\d+):/m.exec(block)?.[1];
    const json = /^Tool:\n(.+)$/m.exec(block)?.[1];
    return id && json ? [{ id, tool: JSON.parse(json) as HostedTool }] : [];
  });
}

function entryOf(entry: Listed, limitIn: string): JsonMap {
  const name = `${entry.method.toLowerCase()}_${entry.path
    .replace(/[{}]/g, "")
    .replace(/[^a-z0-9]+/gi, "_")
    .replace(/^_|_$/g, "")}`;
  const parameters =
    entry.path === "/pets" && entry.method === "GET" ? [{ name: "limit", in: limitIn, required: false, schema: { type: "integer" } }] : [];
  return {
    operation: entry.id,
    name,
    method: entry.method.toLowerCase(),
    path: entry.path,
    summary: name,
    description: `Calls ${entry.method} ${entry.path}.`,
    parameters,
  };
}

const LOCATION_ISSUE: McpJevIssue = {
  category: "param_location",
  severity: "major",
  field: "parameters.limit",
  problem: "limit is sent as a header.",
  fix: "Send limit as a query parameter.",
  evidence: "limit (integer) is the page size, sent in the query string",
};

function scripted(options: {
  draft: (entry: Listed, prompt: string) => JsonMap;
  review: (id: string, tool: HostedTool, round: number) => { pass: boolean; score: number; issues: McpJevIssue[] };
}): { complete: McpBuilderComplete; calls: Call[] } {
  const calls: Call[] = [];
  const rounds = new Map<string, number>();
  const complete: McpBuilderComplete = async (messages, _tools, callOptions) => {
    const system = textOf(messages[0]);
    const prompt = textOf(messages.find((message) => message.role === "user"));
    calls.push({ system, prompt, options: callOptions });
    if (system.startsWith("You are Jev")) {
      const reviews = toolsInReview(prompt).map(({ id, tool }) => {
        const round = (rounds.get(id) ?? 0) + 1;
        rounds.set(id, round);
        return { operation: id, ...options.review(id, tool, round) };
      });
      return turn(JSON.stringify({ reviews }));
    }
    return turn(JSON.stringify({ ...SERVER, operations: listed(prompt).map((entry) => options.draft(entry, prompt)), skipped: [] }));
  };
  return { complete, calls };
}

function limitPlace(tool: HostedTool): string {
  return tool.params?.find((param) => param.arg === "limit")?.in ?? (tool.query.includes("limit") || tool.method === "GET" ? "query" : "body");
}

function listOperation(state: McpCoverageState) {
  return state.operations.find((operation) => operation.method === "GET" && operation.path === "/pets")!;
}

test("a parameter in the wrong place is flagged by Jev, redrafted with the findings, and ends fixed", async () => {
  const inventory = inventoryOf();
  const state = stateOf(inventory);
  const { complete, calls } = scripted({
    draft: (entry, prompt) => entryOf(entry, prompt.includes(`Reviewer findings for ${entry.id}`) ? "query" : "header"),
    review: (_id, tool) =>
      limitPlace(tool) === "header" ? { pass: false, score: 0.3, issues: [LOCATION_ISSUE] } : { pass: true, score: 0.95, issues: [] },
  });
  await draftCoverage(runOf(state, inventory, { rounds: 3, model: "jev-model", jev: complete, jevUntil: Number.POSITIVE_INFINITY }), complete);
  const list = listOperation(state);
  assert.equal(list.status, "covered");
  assert.equal(list.review?.status, "fixed");
  assert.equal(list.review?.rounds, 2);
  assert.equal(list.review?.score, 0.95);
  const tool = state.tools.find((entry) => entry.name === list.tool)!;
  assert.equal(limitPlace(tool), "query");
  const others = state.operations.filter((operation) => operation !== list);
  assert.ok(others.every((operation) => operation.review?.status === "passed"));
  const redraft = calls.find((call) => !call.system.startsWith("You are Jev") && call.prompt.includes("Reviewer findings"))!;
  assert.match(
    redraft.prompt,
    /major param_location at parameters\.limit: limit is sent as a header\. Fix: Send limit as a query parameter\. Evidence: "limit \(integer\) is the page size/,
  );
  assert.match(redraft.prompt, /Previous draft \(compiled tool\):/);
  assert.equal(listed(redraft.prompt).length, 1);
  const drafting = calls.filter((call) => !call.system.startsWith("You are Jev"));
  const judging = calls.filter((call) => call.system.startsWith("You are Jev"));
  assert.ok(drafting.every((call) => call.options?.responseFormat === DRAFT_RESPONSE_FORMAT));
  assert.ok(judging.every((call) => call.options?.responseFormat === JEV_RESPONSE_FORMAT));
  assert.ok(judging.every((call) => !call.prompt.includes("Reviewer findings")));
  assert.match(judging[0]!.prompt, /Example request:\nGET https:\/\/api\.pets\.test\/v1\/pets/);
  const coverage = coverageOf(state, inventory);
  assert.deepEqual(
    { passed: coverage.review?.passed, fixed: coverage.review?.fixed, unresolved: coverage.review?.unresolved, model: coverage.review?.model },
    { passed: others.length, fixed: 1, unresolved: 0, model: "jev-model" },
  );
  assert.deepEqual(coverage.review?.categories, { param_location: 1 });
});

test("an operation that never passes keeps its best draft and ends unresolved after the last round", async () => {
  const inventory = inventoryOf();
  const state = stateOf(inventory);
  const scores = [0.6, 0.2, 0.4];
  const { complete, calls } = scripted({
    draft: (entry, prompt) => {
      const round = prompt.match(/Reviewer findings for (op\d+) \(round (\d+)\)/)?.[2] ?? "1";
      const drafted = entryOf(entry, "header");
      return entry.path === "/pets" && entry.method === "GET" ? { ...drafted, description: `Draft ${round}.` } : drafted;
    },
    review: (_id, tool, round) =>
      tool.method === "GET" && tool.path === "/pets"
        ? { pass: false, score: scores[round - 1]!, issues: [{ ...LOCATION_ISSUE, problem: `Round ${round}.` }] }
        : { pass: true, score: 1, issues: [] },
  });
  await draftCoverage(runOf(state, inventory, { rounds: 3, model: "jev-model", jev: complete, jevUntil: Number.POSITIVE_INFINITY }), complete);
  const list = listOperation(state);
  assert.equal(list.status, "covered");
  assert.equal(list.review?.status, "unresolved");
  assert.equal(list.review?.rounds, 3);
  assert.equal(list.review?.score, 0.6);
  assert.equal(list.review?.issues[0]?.problem, "Round 1.");
  assert.equal(state.tools.find((tool) => tool.name === list.tool)?.description, "Draft 1.");
  assert.equal(calls.filter((call) => call.prompt.includes(`Reviewer findings for ${list.id}`)).length, 2);
  assert.equal(coverageOf(state, inventory).review?.unresolved, 1);
});

test("when the budget runs out before Jev answers, the drafted tools stay and their reviews end unreviewed", async () => {
  const inventory = inventoryOf();
  const state = stateOf(inventory);
  const { complete } = scripted({ draft: (entry) => entryOf(entry, "query"), review: () => ({ pass: true, score: 1, issues: [] }) });
  const usage = emptyUsage();
  const limited = budgetedComplete(complete, { modelCalls: 1, inputTokens: 10_000_000 }, usage);
  await draftCoverage(runOf(state, inventory, { rounds: 3, model: "jev-model", jev: limited, jevUntil: Number.POSITIVE_INFINITY }), limited);
  assert.equal(usage.modelCalls, 1);
  assert.equal(usage.exhausted, true);
  assert.equal(state.tools.length, state.operations.length);
  assert.ok(state.operations.every((operation) => operation.status === "covered" && operation.review?.status === "unreviewed"));
  assert.equal(coverageOf(state, inventory).review?.unreviewed, state.operations.length);
});

test("lint alone redrafts a wrong method when Jev is off", async () => {
  const inventory = inventoryOf();
  const state = stateOf(inventory);
  const { complete, calls } = scripted({
    draft: (entry, prompt) => {
      const drafted = entryOf(entry, "query");
      if (entry.path !== "/pets/{petId}" || entry.method !== "GET" || prompt.includes(`Reviewer findings for ${entry.id}`)) return drafted;
      return { ...drafted, method: "post" };
    },
    review: () => ({ pass: true, score: 1, issues: [] }),
  });
  await draftCoverage(runOf(state, inventory, { rounds: 2, model: "", jev: null, jevUntil: 0 }), complete);
  assert.ok(calls.every((call) => !call.system.startsWith("You are Jev")));
  const get = state.operations.find((operation) => operation.method === "GET" && operation.path === "/pets/{petId}")!;
  const flagged = calls.find((call) => call.prompt.includes(`Reviewer findings for ${get.id}`))!;
  assert.match(flagged.prompt, /blocker method_wrong at method: The operation is GET but the tool calls POST\. Fix: Use GET\./);
  assert.equal(get.review?.status, "fixed");
  assert.equal(state.tools.find((tool) => tool.name === get.tool)?.method, "GET");
  const others = state.operations.filter((operation) => operation !== get);
  assert.ok(others.every((operation) => operation.review?.status === "unreviewed"));
  const summary = coverageOf(state, inventory).review!;
  assert.equal(summary.enabled, false);
  assert.deepEqual(summary.categories, { method_wrong: 1 });
});

test("categories seen three times become build-wide lessons in the drafting prompt of later batches", async () => {
  const inventory = inventoryOf();
  const state = stateOf(inventory);
  const { complete, calls } = scripted({
    draft: (entry) => entryOf(entry, "query"),
    review: (_id, _tool, round) =>
      round === 1
        ? {
            pass: false,
            score: 0.5,
            issues: [{ ...LOCATION_ISSUE, category: "param_required", fix: "Mark the documented parameters as required." }],
          }
        : { pass: true, score: 0.9, issues: [] },
  });
  await draftCoverage(runOf(state, inventory, { rounds: 3, model: "jev-model", jev: complete, jevUntil: Number.POSITIVE_INFINITY }), complete);
  assert.ok(state.operations.length >= 3);
  const drafting = calls.filter((call) => !call.system.startsWith("You are Jev"));
  assert.equal(drafting[0]!.system, BATCH_SYSTEM);
  const later = drafting.at(-1)!;
  assert.match(
    later.system,
    /Lessons the reviewer found in earlier batches of this API:\n- Mark parameters required exactly as the documentation does\. Reviewer advice seen \d+ times: "Mark the documented parameters as required\."/,
  );
  const summary = coverageOf(state, inventory).review!;
  assert.equal(summary.categories.param_required, state.operations.length);
  assert.deepEqual(summary.lessons, [
    {
      category: "param_required",
      count: state.operations.length,
      advice: "Mark the documented parameters as required.",
      adviceCount: state.operations.length,
    },
  ]);
  assert.equal(summary.fixed, state.operations.length);
});

test("spec-imported operations are linted without Jev calls", async () => {
  const inventory = inventoryOf();
  const state: McpCoverageState = { ...stateOf(inventory), server: { ...SERVER, authType: "bearer" } };
  for (const operation of state.operations) {
    operation.sources = operation.sources.map((source) => ({ ...source, origin: "spec" as const }));
    operation.status = "covered";
    operation.tool = `${operation.method.toLowerCase()}_${operation.id}`;
    state.tools.push({
      name: operation.tool,
      title: operation.tool,
      description: "From the spec.",
      action: operation.method === "GET" ? "read" : "delete",
      method: operation.method,
      path: operation.path,
      query: [],
      inputSchema: {
        type: "object",
        properties: operation.path.includes("{petId}") ? { petId: { type: "string" } } : {},
        ...(operation.path.includes("{petId}") ? { required: ["petId"] } : {}),
      },
    });
  }
  const { complete, calls } = scripted({ draft: (entry) => entryOf(entry, "query"), review: () => ({ pass: true, score: 1, issues: [] }) });
  await draftCoverage(runOf(state, inventory, { rounds: 3, model: "jev-model", jev: complete, jevUntil: Number.POSITIVE_INFINITY }), complete);
  assert.equal(calls.length, 0);
  assert.ok(state.operations.every((operation) => operation.review?.status === "passed" && operation.review.rounds === 1));
});

test("Jev answers are read strictly: unknown categories drop, issues without evidence count as minor", () => {
  const verdicts = readJevAnswer(
    JSON.stringify({
      reviews: [
        { operation: "op1", pass: false, score: 0.9, issues: [{ ...LOCATION_ISSUE }, { ...LOCATION_ISSUE, category: "made_up" }] },
        { operation: "op2", pass: false, score: 0.4, issues: [{ ...LOCATION_ISSUE, evidence: "" }] },
        { operation: "op9", pass: true, score: 1, issues: [] },
      ],
    }),
    new Set(["op1", "op2"]),
  );
  assert.deepEqual([...verdicts.keys()], ["op1", "op2"]);
  assert.equal(verdicts.get("op1")!.issues.length, 1);
  assert.equal(verdicts.get("op1")!.score, 0.69);
  assert.equal(verdicts.get("op2")!.issues[0]!.severity, "minor");
  const ledger = emptyLedger(true, "jev");
  recordIssues(ledger, [LOCATION_ISSUE, LOCATION_ISSUE]);
  assert.deepEqual(lessonsOf(ledger), []);
  recordIssues(ledger, [LOCATION_ISSUE, { ...LOCATION_ISSUE, severity: "minor" }]);
  assert.deepEqual(lessonsOf(ledger), [
    'Put each parameter where this API documents it: path, query, header, cookie, or body. Reviewer advice seen 3 times: "Send limit as a query parameter."',
  ]);
  assert.deepEqual(reviewLessons(ledger), [
    { category: "param_location", count: 3, advice: "Send limit as a query parameter.", adviceCount: 3 },
  ]);
});
