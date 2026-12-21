import assert from "node:assert/strict";
import { test } from "bun:test";
import { buildMeter, coverageRows, reviewCategories, reviewedTotal } from "@/app/(app)/mcp/_components/builder-build-view";
import { openApiHref, paramRows, summaryTone, verificationCounts } from "@/app/(app)/mcp/[id]/_components/hosted-tool-view";
import { verificationOf } from "@/lib/mcp/server-view";
import type { McpBuildView, McpCoverage, McpOperation, McpReviewSummary } from "@/types/mcp-build";
import type { McpHostedToolView, McpVerifySummary } from "@/types/mcp-verify";

function hosted(extra: Partial<McpHostedToolView> = {}): McpHostedToolView {
  return {
    name: "list_issues",
    title: "",
    description: "",
    action: "read",
    method: "GET",
    path: "/repos/{repo}/issues",
    query: ["legacy"],
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string" },
        labels: { type: "array", items: { type: "string" } },
        filter: { type: "object", description: "Filter" },
        legacy: { type: ["string", "null"] },
        traceId: { type: "string" },
      },
    },
    params: [
      { arg: "labels", name: "labels[]", in: "query", style: "form", explode: false },
      { arg: "filter", name: "filter", in: "query", style: "deepObject" },
      { arg: "traceId", name: "X-Trace-Id", in: "header" },
    ],
    required: ["repo"],
    ...extra,
  };
}

test("parameter rows show wire names, locations, styles, and body fields", () => {
  assert.deepEqual(
    paramRows(hosted()).map((row) => [row.arg, row.name, row.location, row.style, row.explode, row.required, row.type]),
    [
      ["repo", "repo", "path", null, null, true, "string"],
      ["labels", "labels[]", "query", "form", false, false, "string[]"],
      ["filter", "filter", "query", "deepObject", null, false, "object"],
      ["legacy", "legacy", "query", null, null, false, "string"],
      ["traceId", "X-Trace-Id", "header", null, null, false, "string"],
    ],
  );
  const post = hosted({
    method: "POST",
    path: "/issues",
    query: [],
    params: [],
    inputSchema: { type: "object", properties: { issueTitle: { type: "string" } } },
    body: { encoding: "form", fields: { issueTitle: "title" } },
  });
  assert.deepEqual(
    paramRows(post).map((row) => [row.arg, row.name, row.location]),
    [["issueTitle", "title", "body"]],
  );
});

test("parameter rows follow the path, then query, header, and body, required first", () => {
  const stored = hosted({
    method: "POST",
    path: "/orgs/{org}/repos/{repo}/labels",
    query: ["page"],
    params: [],
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        page: { type: "integer" },
        repo: { type: "string" },
        color: { type: "string" },
        org: { type: "string" },
      },
    },
    required: ["org", "repo", "color"],
  });
  assert.deepEqual(
    paramRows(stored).map((row) => [row.arg, row.location]),
    [
      ["org", "path"],
      ["repo", "path"],
      ["page", "query"],
      ["color", "body"],
      ["name", "body"],
    ],
  );
});

test("verification helpers count stored checks and pick the summary tone", () => {
  const at = "2026-12-16T10:00:00.000Z";
  assert.deepEqual(
    verificationCounts({ a: { status: "passed", at }, b: { status: "failed", at, httpStatus: 500 }, c: { status: "passed", at } }),
    { passed: 2, failed: 1, untested: 0 },
  );
  assert.deepEqual(verificationCounts(undefined), { passed: 0, failed: 0, untested: 0 });
  const summary: McpVerifySummary = {
    at,
    instanceId: null,
    calls: 3,
    passed: 3,
    failed: 0,
    untested: 0,
    skipped: 2,
    inferred: 1,
    capped: false,
    tools: [],
  };
  assert.equal(summaryTone(summary), "success");
  assert.equal(summaryTone({ ...summary, failed: 1 }), "danger");
  assert.equal(summaryTone({ ...summary, capped: true }), "warning");
  assert.equal(summaryTone({ ...summary, passed: 0 }), "warning");
  assert.equal(openApiHref("srv 1", "yaml"), "/internal-api/mcp/servers/srv%201/openapi?format=yaml");
});

test("the server view lists only tools that carry a verification", () => {
  const at = "2026-12-16T10:00:00.000Z";
  assert.deepEqual(
    verificationOf({
      tools: [
        { ...hosted(), verification: { status: "passed", at, httpStatus: 200 } },
        { ...hosted(), name: "get_issue" },
      ],
    }),
    { list_issues: { status: "passed", at, httpStatus: 200 } },
  );
});

function operation(id: string, review?: McpOperation["review"]): McpOperation {
  return {
    id,
    method: "GET",
    path: `/${id}`,
    title: id,
    status: "covered",
    tool: id,
    sources: [],
    code: "",
    reason: "",
    attempts: 1,
    ...(review ? { review } : {}),
  } as McpOperation;
}

test("coverage filters unresolved reviews and the summary sorts categories by count", () => {
  const coverage = {
    operations: [
      operation("a", { status: "passed", rounds: 1, score: 0.9, issues: [] }),
      operation("b", {
        status: "unresolved",
        rounds: 3,
        score: 0.4,
        issues: [{ category: "param_location", severity: "major", field: "params.q", problem: "p", fix: "f", evidence: "e" }],
      }),
      operation("c"),
    ],
  } as unknown as McpCoverage;
  assert.deepEqual(
    coverageRows(coverage, "unresolved", "").map((row) => row.id),
    ["b"],
  );
  assert.deepEqual(
    coverageRows(coverage, "covered", "").map((row) => row.id),
    ["a", "b", "c"],
  );
  const summary: McpReviewSummary = {
    enabled: true,
    model: "judge",
    passed: 4,
    fixed: 2,
    unresolved: 1,
    unreviewed: 0,
    categories: { query_style: 1, param_location: 3, body_shape: 3 },
    lessons: [],
  };
  assert.deepEqual(reviewCategories(summary), [
    { category: "body_shape", count: 3 },
    { category: "param_location", count: 3 },
    { category: "query_style", count: 1 },
  ]);
  assert.equal(reviewedTotal(summary), 7);
});

test("the review phase shows a determinate meter", () => {
  const build = { status: "drafting", progress: { phase: "review", done: 3, total: 8 } } as unknown as McpBuildView;
  assert.deepEqual(buildMeter(build), { value: 3, max: 8, indeterminate: false });
});
