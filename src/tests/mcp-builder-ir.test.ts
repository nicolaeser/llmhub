import assert from "node:assert/strict";
import { test } from "bun:test";
import { readBatchAnswer } from "@/lib/mcp/builder-agent";
import { DRAFT_RESPONSE_FORMAT, compileOperation, isOperationEntry, operationDocument } from "@/lib/mcp/builder-ir";
import { blocking, hasBlocker, issueScore, lintTool } from "@/lib/mcp/builder-lint";
import type { HostedTool } from "@/types/mcp";

const BASE = "https://api.files.test/v1";
const LINT = { basePath: "", serverBase: "/v1" };

function tool(change: Partial<HostedTool>): HostedTool {
  return {
    name: "list_pets",
    title: "List pets",
    description: "Lists pets.",
    action: "read",
    method: "GET",
    path: "/pets",
    query: [],
    inputSchema: { type: "object", properties: {} },
    ...change,
  };
}

test("an OpenAPI operation answer compiles header, pipe-delimited query, and multipart parts through importOpenApi", () => {
  const compiled = compileOperation(
    {
      operation: "op1",
      name: "upload file",
      action: "write",
      method: "post",
      path: "/v1/folders/:folder_id/files",
      summary: "Upload a file",
      parameters: [
        { name: "X-Request-Id", in: "header", required: false, schema: { type: "string" } },
        { name: "tags", in: "query", style: "pipeDelimited", explode: false, schema: { type: "array", items: { type: "string" } } },
      ],
      requestBody: {
        required: true,
        content: {
          "multipart/form-data": {
            schema: { type: "object", properties: { file: { type: "string", format: "binary" }, note: { type: "string" } }, required: ["file"] },
          },
        },
      },
    },
    BASE,
  );
  assert.ok(compiled);
  assert.equal(compiled.name, "upload_file");
  assert.equal(compiled.path, "/folders/{folder_id}/files");
  assert.equal(compiled.action, "write");
  assert.deepEqual(
    compiled.params?.map((param) => [param.name, param.in, param.style ?? "", param.explode ?? true]),
    [
      ["folder_id", "path", "", true],
      ["tags", "query", "pipeDelimited", false],
      ["X-Request-Id", "header", "", true],
    ],
  );
  assert.equal(compiled.body?.encoding, "multipart");
  assert.deepEqual(compiled.body?.files, ["file"]);
  assert.deepEqual((compiled.inputSchema.required as string[]).sort(), ["file", "folder_id"]);
  assert.deepEqual(lintTool(compiled, { method: "POST", path: "/folders/{folderId}/files" }, LINT), []);
});

test("a form body compiles to form encoding and undeclared path and query names are added", () => {
  const login = compileOperation(
    {
      operation: "op2",
      name: "create_token",
      method: "POST",
      path: "/token",
      requestBody: {
        content: { "application/x-www-form-urlencoded": { schema: { type: "object", properties: { username: { type: "string" } } } } },
      },
    },
    BASE,
  );
  assert.equal(login?.body?.encoding, "form");
  const wrapped = operationDocument(
    { operation: "op3", name: "get_pet", method: "GET", path: "https://api.files.test/v1/pets/{pet id}?expand=true" },
    BASE,
  );
  assert.ok(wrapped);
  assert.equal(wrapped.path, "/pets/{pet_id}");
  const operation = (wrapped.document.paths as Record<string, Record<string, { parameters: { name: string; in: string }[] }>>)["/pets/{pet_id}"]!
    .get!;
  assert.deepEqual(
    operation.parameters.map((parameter) => `${parameter.in}:${parameter.name}`),
    ["path:pet_id", "query:expand"],
  );
});

test("batch answers read OpenAPI operations and old tool-shaped entries side by side", () => {
  const answer = readBatchAnswer(
    JSON.stringify({
      name: "Files",
      baseUrl: BASE,
      authType: "bearer",
      operations: [
        {
          operation: "op1",
          name: "list_files",
          method: "get",
          path: "/files",
          summary: "List files",
          parameters: [{ name: "page", in: "query", schema: { type: "integer" } }],
        },
      ],
      tools: [
        {
          operation: "op2",
          name: "get_file",
          title: "Get",
          description: "Gets a file.",
          action: "read",
          method: "GET",
          path: "/files/{id}",
          query: [],
          inputSchema: { type: "object", properties: {} },
        },
      ],
      skipped: [{ operation: "op3", reason: "Webhook." }],
    }),
    BASE,
  );
  assert.deepEqual(
    answer.tools.map((entry) => [entry.operation, entry.tool?.name]),
    [
      ["op1", "list_files"],
      ["op2", "get_file"],
    ],
  );
  assert.deepEqual(answer.tools[0]!.tool?.inputSchema.properties, { page: { type: "integer" } });
  assert.deepEqual(answer.skipped, [{ operation: "op3", reason: "Webhook." }]);
  assert.equal(isOperationEntry({ method: "get", path: "/x", inputSchema: {} }), false);
  assert.equal(isOperationEntry({ method: "get", path: "/x", parameters: [] }), true);
  assert.equal((DRAFT_RESPONSE_FORMAT.json_schema as { name: string }).name, "mcp_tool_batch");
});

test("lint flags wrong locations, missing path arguments, bodies on GET, and file uploads outside multipart", () => {
  const misplaced = lintTool(
    tool({
      path: "/pets/{petId}",
      inputSchema: { type: "object", properties: { petId: { type: "string" } }, required: ["petId"] },
      params: [{ arg: "petId", name: "petId", in: "query" }],
    }),
    { method: "GET", path: "/pets/{id}" },
    LINT,
  );
  assert.deepEqual(
    misplaced.map((issue) => `${issue.severity}:${issue.category}`),
    ["blocker:param_location"],
  );
  const missing = lintTool(tool({ path: "/pets/{petId}" }), { method: "GET", path: "/pets/{petId}" }, LINT);
  assert.deepEqual(
    missing.map((issue) => issue.category),
    ["param_missing"],
  );
  const bodyOnGet = lintTool(tool({ body: { encoding: "json" } }), { method: "GET", path: "/pets" }, LINT);
  assert.deepEqual(
    bodyOnGet.map((issue) => issue.category),
    ["body_encoding"],
  );
  const files = lintTool(
    tool({
      method: "POST",
      action: "write",
      inputSchema: { type: "object", properties: { file: { type: "string" } } },
      body: { encoding: "json", files: ["file"] },
    }),
    { method: "POST", path: "/pets" },
    LINT,
  );
  assert.ok(hasBlocker(files));
  assert.deepEqual(
    files.map((issue) => issue.category),
    ["body_encoding"],
  );
  const wrongMethod = lintTool(tool({}), { method: "DELETE", path: "/pets" }, LINT);
  assert.deepEqual(
    wrongMethod.map((issue) => issue.category),
    ["method_wrong"],
  );
  const credential = lintTool(
    tool({
      inputSchema: { type: "object", properties: { token: { type: "string" } } },
      params: [{ arg: "token", name: "Authorization", in: "header" }],
    }),
    null,
    LINT,
  );
  assert.deepEqual(
    credential.map((issue) => issue.category),
    ["auth_wrong"],
  );
  const types = lintTool(
    tool({
      description: "",
      inputSchema: { type: "object", properties: { when: { type: "datetime" }, kind: { type: "string", enum: [1, 2] } }, required: ["other"] },
    }),
    null,
    LINT,
  );
  assert.deepEqual(types.map((issue) => `${issue.severity}:${issue.category}`).sort(), [
    "major:param_required",
    "major:param_type",
    "minor:description_poor",
    "minor:param_type",
  ]);
  assert.equal(blocking([{ category: "description_poor", severity: "minor", field: "", problem: "", fix: "", evidence: "" }]), false);
  assert.equal(issueScore(types), 0.4);
});
