import assert from "node:assert/strict";
import { test } from "bun:test";
import { HOSTED_FILE_SCHEMA } from "@/lib/mcp/hosted";
import { importOpenApi } from "@/lib/mcp/openapi";
import { exportOpenApi } from "@/lib/mcp/openapi-export";
import type { JsonMap } from "@/types/gateway";
import type { HostedParam, HostedSpec, HostedTool } from "@/types/mcp";

const server = {
  name: "Shop",
  description: "Orders and files.",
  baseUrl: "https://api.example.com/v2",
  authType: "header" as const,
  authHeader: "X-Api-Key",
};

const spec: HostedSpec = {
  headers: { "Notion-Version": "2022-06-28" },
  session: {
    method: "POST",
    path: "/access/ticket",
    encoding: "form",
    fields: { username: "{username}", password: "{password}" },
    tokens: { ticket: { from: "body", name: "/data/ticket" } },
    apply: [{ in: "cookie", name: "PVEAuthCookie", source: "ticket" }],
    ttlSeconds: 7200,
  },
  tools: [
    {
      name: "list_orders",
      title: "List orders",
      description: "Lists orders, newest first.",
      action: "read",
      method: "GET",
      path: "/orders",
      query: [],
      inputSchema: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["open", "closed"] },
          filter: { type: "object", additionalProperties: { type: "string" } },
          page_size: { type: "integer", maximum: 100 },
          cursor: { type: "string" },
        },
      },
      params: [
        { arg: "status", name: "status", in: "query" },
        { arg: "filter", name: "filter", in: "query", style: "deepObject", explode: true },
        { arg: "page_size", name: "page[size]", in: "query" },
        { arg: "cursor", name: "cursor", in: "query" },
      ],
      headers: { Accept: "application/vnd.shop+json", "X-Client": "hub" },
      response: {
        accept: "application/vnd.shop+json",
        outputSchema: {
          type: "object",
          properties: { data: { type: "array", items: { type: "object", properties: { id: { type: "string" } } } } },
        },
        items: "/data",
        pagination: { kind: "cursor", param: "cursor", next: "/meta/next" },
        headers: ["X-Total-Count"],
      },
      examples: [{ status: "open", page_size: 10 }],
    },
    {
      name: "update_order",
      title: "Update an order",
      description: "Updates an order.",
      action: "write",
      method: "PATCH",
      path: "/orders/{id}",
      query: [],
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" }, body_id: { type: "string" }, note: { type: "string" }, Idempotency_Key: { type: "string" } },
        required: ["id", "note"],
      },
      params: [
        { arg: "id", name: "id", in: "path" },
        { arg: "Idempotency_Key", name: "Idempotency-Key", in: "header" },
      ],
      body: { encoding: "json", contentType: "application/merge-patch+json", fields: { body_id: "id" } },
    },
    {
      name: "upload_file",
      title: "Upload a file",
      description: "Uploads files.",
      action: "write",
      method: "POST",
      path: "/files",
      query: [],
      inputSchema: {
        type: "object",
        properties: {
          file: HOSTED_FILE_SCHEMA,
          label: { type: "string" },
        },
        required: ["file"],
      },
      body: { encoding: "multipart", files: ["file"] },
    },
    {
      name: "replace_tags",
      title: "Replace tags",
      description: "Replaces all tags.",
      action: "write",
      method: "PUT",
      path: "/tags",
      query: [],
      inputSchema: { type: "object", properties: { tags: { type: "array", items: { type: "string" } } }, required: ["tags"] },
      body: { encoding: "json", root: "tags" },
    },
    {
      name: "user",
      title: "Read a user",
      description: "GraphQL user query.",
      action: "read",
      method: "POST",
      path: "/graphql",
      query: [],
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      body: { encoding: "json", into: "variables", fixed: { query: "query User($id: ID!) { user(id: $id) { name } }" } },
    },
    {
      name: "users",
      title: "List users",
      description: "GraphQL users query.",
      action: "read",
      method: "POST",
      path: "/graphql",
      query: [],
      inputSchema: { type: "object", properties: { first: { type: "integer" } } },
      body: { encoding: "json", into: "variables", fixed: { query: "query { users { name } }" } },
    },
    {
      name: "search_items",
      title: "Search items",
      description: "Searches items.",
      action: "read",
      method: "POST",
      path: "/items/search",
      query: ["dry_run"],
      inputSchema: { type: "object", properties: { dry_run: { type: "boolean" }, text: { type: "string" } }, additionalProperties: true },
    },
    {
      name: "get_report",
      title: "Get a report",
      description: "Downloads the report.",
      action: "read",
      method: "GET",
      path: "/reports/{report_id}",
      query: [],
      inputSchema: { type: "object", properties: { report_id: { type: "string" } }, required: ["report_id"] },
      response: { kind: "text", accept: "text/csv" },
    },
  ],
};

function placed(tool: HostedTool): HostedParam[] {
  const properties = Object.keys((tool.inputSchema.properties as JsonMap) ?? {});
  const explicit = new Map((tool.params ?? []).filter((param) => param.in !== "path").map((param) => [param.arg, param]));
  const readMethod = tool.method === "GET" || tool.method === "DELETE";
  return properties
    .filter((arg) => !tool.path.includes(`{${arg}}`))
    .flatMap((arg): HostedParam[] => {
      const found = explicit.get(arg);
      if (found) return [found];
      return tool.query.includes(arg) || readMethod ? [{ arg, name: arg, in: "query" }] : [];
    });
}

function comparable(tool: HostedTool): JsonMap {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    action: tool.action,
    method: tool.method,
    path: tool.path,
    params: placed(tool),
    properties: tool.inputSchema.properties,
    required: [...((tool.inputSchema.required as string[] | undefined) ?? [])].sort(),
    open: tool.inputSchema.additionalProperties === true,
    headers: tool.headers ?? {},
    body: tool.body ?? null,
    response: tool.response ?? null,
    examples: tool.examples ?? [],
  };
}

test("exportOpenApi writes a valid OpenAPI 3.1 document", () => {
  const document = exportOpenApi(server, spec);
  assert.equal(document.openapi, "3.1.0");
  assert.deepEqual(document.info, { title: "Shop", version: "1.0.0", description: "Orders and files." });
  assert.deepEqual(document.servers, [{ url: "https://api.example.com/v2" }]);
  assert.deepEqual(document.components, { securitySchemes: { hostedAuth: { type: "apiKey", in: "header", name: "X-Api-Key" } } });
  assert.deepEqual(document.security, [{ hostedAuth: [] }]);
  assert.deepEqual(document["x-llmhub-headers"], spec.headers);
  assert.deepEqual(document["x-llmhub-session"], spec.session);
  const paths = document.paths as Record<string, Record<string, JsonMap>>;
  assert.deepEqual(Object.keys(paths), [
    "/orders",
    "/orders/{id}",
    "/files",
    "/tags",
    "/graphql",
    "/graphql#users",
    "/items/search",
    "/reports/{report_id}",
  ]);
  const list = paths["/orders"]!.get!;
  assert.deepEqual(
    (list.parameters as JsonMap[]).map((parameter) => [parameter.name, parameter.in, parameter.style ?? null]),
    [
      ["status", "query", null],
      ["filter", "query", "deepObject"],
      ["page[size]", "query", null],
      ["cursor", "query", null],
      ["X-Client", "header", null],
    ],
  );
  assert.equal(list["x-llmhub-items"], "/data");
  assert.deepEqual(Object.keys((list.responses as JsonMap)["200"] as JsonMap), ["description", "content", "headers"]);
  const update = paths["/orders/{id}"]!.patch!;
  assert.deepEqual(update.requestBody, {
    required: true,
    content: {
      "application/merge-patch+json": {
        schema: {
          type: "object",
          properties: { id: { type: "string", "x-llmhub-arg": "body_id" }, note: { type: "string" } },
          required: ["note"],
        },
      },
    },
  });
  const upload = paths["/files"]!.post!;
  assert.deepEqual(((upload.requestBody as JsonMap).content as JsonMap)["multipart/form-data"], {
    schema: {
      type: "object",
      properties: { file: { type: "string", format: "binary", description: HOSTED_FILE_SCHEMA.description }, label: { type: "string" } },
      required: ["file"],
    },
  });
  const graph = paths["/graphql"]!.post!;
  assert.deepEqual(((graph.requestBody as JsonMap).content as JsonMap)["application/json"], {
    schema: {
      type: "object",
      properties: {
        query: { const: "query User($id: ID!) { user(id: $id) { name } }" },
        variables: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      },
      required: ["query", "variables"],
    },
  });
  assert.deepEqual(exportOpenApi({ ...server, authType: "none", baseUrl: "" }, { tools: [] }), {
    openapi: "3.1.0",
    info: { title: "Shop", version: "1.0.0", description: "Orders and files." },
    paths: {},
  });
});

test("importOpenApi reads an exported document back into equivalent tools", () => {
  const imported = importOpenApi(exportOpenApi(server, spec));
  assert.equal(imported.server.baseUrl, server.baseUrl);
  assert.equal(imported.server.authType, "header");
  assert.equal(imported.server.authHeader, "X-Api-Key");
  assert.deepEqual(imported.spec, { headers: spec.headers, session: spec.session });
  assert.deepEqual(imported.tools.map(comparable), spec.tools.map(comparable));
});

test("an imported OpenAPI document survives export and import unchanged", () => {
  const source: JsonMap = {
    openapi: "3.0.3",
    info: { title: "Pets" },
    servers: [{ url: "https://pets.example.com/api" }],
    components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
    paths: {
      "/pets": {
        get: {
          operationId: "listPets",
          parameters: [
            { name: "page", in: "query", schema: { type: "integer" }, example: 2 },
            { name: "tags", in: "query", style: "pipeDelimited", schema: { type: "array", items: { type: "string" } } },
          ],
          responses: {
            "200": {
              description: "ok",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      results: { type: "array", items: { type: "object", properties: { name: { type: "string", nullable: true } } } },
                    },
                  },
                },
              },
            },
          },
        },
        post: {
          operationId: "createPet",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["name"],
                  properties: { name: { type: "string" }, "birth-date": { type: "string", format: "date" } },
                },
                example: { name: "Rex", "birth-date": "2020-01-01" },
              },
            },
          },
        },
      },
      "/pets/{pet-id}/photo": {
        put: {
          operationId: "putPhoto",
          parameters: [{ name: "pet-id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: { content: { "image/png": { schema: { type: "string", format: "binary" } } } },
          responses: { "200": { description: "ok", content: { "image/png": {} } } },
        },
      },
      "/legacy/{id}": {
        put: {
          operationId: "updateLegacy",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: { content: { "application/json": { schema: { type: "object" } } } },
        },
      },
    },
  };
  const first = importOpenApi(source);
  const second = importOpenApi(exportOpenApi(first.server, { tools: first.tools }));
  assert.equal(second.server.authType, "bearer");
  assert.deepEqual(second.tools.map(comparable), first.tools.map(comparable));
  const create = first.tools.find((tool) => tool.name === "createPet")!;
  assert.deepEqual(create.examples, [{ name: "Rex", birth_date: "2020-01-01" }]);
  assert.deepEqual(first.tools.find((tool) => tool.name === "putPhoto")!.body, { encoding: "binary", contentType: "image/png", root: "body" });
});
