import assert from "node:assert/strict";
import { test } from "bun:test";
import { BuildBudgetError, budgetedComplete, budgetLeft, emptyUsage, estimateInputTokens, isBudgetError } from "@/lib/mcp/build-budget";
import { coverageCounts, discoverOperations, draftCoverage } from "@/lib/mcp/builder-agent";
import { discoveryUrls } from "@/lib/mcp/builder";
import { endpointHints } from "@/lib/mcp/docs-content";
import { memoryDocsLibrary, operationContextReader } from "@/lib/mcp/docs-index";
import { buildInventory } from "@/lib/mcp/docs-inventory";
import { buildBudgetSchema, buildRetrySchema, buildStartSchema, DEFAULT_BUILD_BUDGET, MAX_BUILD_BUDGET } from "@/schemas/mcp-build";
import type { JsonMap } from "@/types/gateway";
import type { McpBuilderComplete, McpBuilderTurn } from "@/types/mcp";
import type { McpCoverageState } from "@/types/mcp-build";
import { fixturePages } from "./support/html-api-docs";

function turn(text: string, usage?: McpBuilderTurn["usage"]): McpBuilderTurn {
  return { message: {}, text, cut: false, calls: [], toolsAccepted: false, ...(usage ? { usage } : {}) };
}

const MESSAGES: JsonMap[] = [
  { role: "system", content: "x".repeat(400) },
  { role: "user", content: "y".repeat(400) },
];

test("the meter counts every call and the reported input tokens, falls back to an estimate, and refuses past the budget", async () => {
  const usage = emptyUsage();
  let answered = 0;
  const reported = budgetedComplete(
    async () => {
      answered += 1;
      return turn("{}", answered === 1 ? { inputTokens: 1_234, outputTokens: 56 } : undefined);
    },
    { modelCalls: 2, inputTokens: 1_000_000 },
    usage,
  );
  await reported(MESSAGES, null);
  assert.deepEqual(usage, { modelCalls: 1, inputTokens: 1_234, outputTokens: 56, exhausted: false });
  await reported(MESSAGES, [{ type: "function" }]);
  assert.equal(usage.modelCalls, 2);
  assert.equal(usage.inputTokens, 1_234 + estimateInputTokens(MESSAGES, [{ type: "function" }]));
  await assert.rejects(reported(MESSAGES, null), (err) => isBudgetError(err) && err.message === "MCP_BUILDER_BUDGET");
  assert.equal(answered, 2);
  assert.equal(usage.exhausted, true);
});

test("a call whose estimated input would cross the token budget is refused before it is sent", async () => {
  const usage = emptyUsage();
  let sent = 0;
  const complete = budgetedComplete(
    async () => {
      sent += 1;
      return turn("{}", { inputTokens: 10, outputTokens: 1 });
    },
    { modelCalls: 100, inputTokens: estimateInputTokens(MESSAGES, null) + 5 },
    usage,
  );
  await complete(MESSAGES, null);
  await assert.rejects(complete(MESSAGES, null), BuildBudgetError);
  assert.equal(sent, 1);
  assert.equal(budgetLeft({ modelCalls: 100, inputTokens: 1_000 }, { ...emptyUsage(), inputTokens: 999 }, 2), false);
  assert.equal(budgetLeft({ modelCalls: 1, inputTokens: 1_000 }, { ...emptyUsage(), modelCalls: 1 }), false);
});

test("budget input defaults, caps, and the retry body", () => {
  assert.deepEqual(buildBudgetSchema.parse({}), DEFAULT_BUILD_BUDGET);
  assert.equal(buildBudgetSchema.safeParse({ modelCalls: MAX_BUILD_BUDGET.modelCalls + 1 }).success, false);
  assert.equal(buildBudgetSchema.safeParse({ modelCalls: 0 }).success, false);
  assert.equal(buildBudgetSchema.safeParse({ inputTokens: 5_000_000, extra: 1 }).success, false);
  assert.equal(buildStartSchema.parse({ instruction: "x" }).budget, undefined);
  assert.deepEqual(buildStartSchema.parse({ instruction: "x", budget: { modelCalls: 5 } }).budget, {
    modelCalls: 5,
    inputTokens: DEFAULT_BUILD_BUDGET.inputTokens,
  });
  assert.equal(buildRetrySchema.safeParse({ id: "b1" }).success, true);
  assert.equal(buildRetrySchema.safeParse({ id: "b1", budget: { modelCalls: 50 } }).success, true);
});

test("drafting that runs out of budget ends every remaining operation as failed with code budget", async () => {
  const pages = fixturePages();
  const inventory = buildInventory({ pages, hints: pages.flatMap((page) => endpointHints(page.text, page.url)), specs: [], address: "" });
  const library = memoryDocsLibrary(pages);
  const state: McpCoverageState = { server: null, tools: [], operations: inventory.operations, extraTools: [], passes: 0 };
  const usage = emptyUsage();
  let sent = 0;
  const complete = budgetedComplete(
    async () => {
      sent += 1;
      return turn(JSON.stringify({ tools: [], skipped: [] }), { inputTokens: 100, outputTokens: 10 });
    },
    { modelCalls: 1, inputTokens: 1_000_000 },
    usage,
  );
  let checkpoints = 0;
  await draftCoverage(
    {
      instruction: "Build every operation.",
      template: "full",
      library,
      state,
      limit: 1000,
      address: "https://api.acme.test/v2",
      basePath: inventory.basePath,
      attachments: [],
      deadline: Date.now() + 60_000,
      contextOf: operationContextReader(library, inventory.operations),
      checkpoint: async () => {
        checkpoints += 1;
        return true;
      },
    },
    complete,
  );
  assert.equal(sent, 1);
  assert.equal(usage.exhausted, true);
  const counts = coverageCounts(state.operations);
  assert.equal(counts.pending, 0);
  assert.equal(counts.covered, 0);
  assert.equal(counts.failed, counts.total);
  assert.ok(state.operations.every((operation) => operation.code === "budget"));
  assert.ok(checkpoints >= 2);
});

test("discovery stops at the budget without marking unread pages as examined", async () => {
  const pages = fixturePages();
  const inventory = buildInventory({ pages, hints: pages.flatMap((page) => endpointHints(page.text, page.url)), specs: [], address: "" });
  const urls = discoveryUrls(inventory.emptyPages, false);
  const examined: string[] = [];
  const refusing: McpBuilderComplete = async () => {
    throw new BuildBudgetError();
  };
  await assert.rejects(
    discoverOperations({
      library: memoryDocsLibrary(pages),
      urls,
      attachments: [],
      instruction: "Build every operation.",
      deadline: Date.now() + 60_000,
      complete: refusing,
      onBatch: async (done) => {
        examined.push(...done);
        return true;
      },
    }),
    BuildBudgetError,
  );
  assert.deepEqual(examined, []);
});
