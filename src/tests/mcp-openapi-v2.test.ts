import assert from "node:assert/strict";
import { test } from "bun:test";
import { importOpenApi } from "@/lib/mcp/openapi";
import { hostedToolSchema } from "@/schemas/mcp";
import type { JsonMap } from "@/types/gateway";
import type { HostedTool } from "@/types/mcp";

function byName(tools: HostedTool[]): Map<string, HostedTool> {
  for (const tool of tools) assert.equal(hostedToolSchema.safeParse(tool).success, true, tool.name);
  return new Map(tools.map((tool) => [tool.name, tool]));
}

function props(tool: HostedTool): Record<string, JsonMap> {
  return tool.inputSchema.properties as Record<string, JsonMap>;
}

function document(paths: JsonMap, extra: JsonMap = {}): JsonMap {
  return { openapi: "3.1.0", info: { title: "Test API" }, servers: [{ url: "https://api.example.com" }], paths, ...extra };
}

test("request bodies keep their media type and shape", () => {
  const imported = importOpenApi(
    document({
      "/tokens": {
        post: {
          operationId: "createToken",
          requestBody: {
            required: true,
            content: {
              "application/x-www-form-urlencoded": {
                schema: {
                  type: "object",
                  required: ["grant_type"],
                  properties: { grant_type: { type: "string" }, "client-id": { type: "string" } },
                },
              },
            },
          },
        },
      },
      "/files": {
        post: {
          operationId: "uploadFile",
          requestBody: {
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  properties: {
                    file: { type: "string", format: "binary", description: "The file" },
                    attachments: { type: "array", items: { type: "string", format: "binary" } },
                    label: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
      "/import.xml": {
        post: {
          operationId: "importXml",
          requestBody: { required: true, content: { "text/xml": { schema: { type: "object", xml: { name: "Order" } } } } },
        },
      },
      "/notes": { put: { operationId: "putNote", requestBody: { content: { "text/markdown": { schema: { type: "string" } } } } } },
      "/blobs": { put: { operationId: "putBlob", requestBody: { content: { "application/octet-stream": {} } } } },
      "/tags": {
        put: {
          operationId: "replaceTags",
          requestBody: { required: true, content: { "application/json": { schema: { type: "array", items: { type: "string" } } } } },
        },
      },
      "/counter": { post: { operationId: "setCounter", requestBody: { content: { "application/json": { schema: { type: "integer" } } } } } },
      "/items/{id}": {
        patch: {
          operationId: "patchItem",
          requestBody: {
            content: {
              "application/xml": { schema: { type: "object" } },
              "application/merge-patch+json": { schema: { type: "object", properties: { label: { type: "string" } } } },
            },
          },
        },
      },
    }),
  );
  const tools = byName(imported.tools);

  const token = tools.get("createToken")!;
  assert.deepEqual(token.body, { encoding: "form", fields: { client_id: "client-id" } });
  assert.deepEqual(Object.keys(props(token)), ["grant_type", "client_id"]);
  assert.deepEqual(token.inputSchema.required, ["grant_type"]);

  const upload = tools.get("uploadFile")!;
  assert.deepEqual(upload.body, { encoding: "multipart", files: ["file", "attachments"] });
  assert.equal(props(upload).file!.description, "The file");
  assert.equal((props(upload).file!.properties as JsonMap).file_id !== undefined, true);
  assert.equal((props(upload).attachments!.items as JsonMap).type, "object");
  assert.equal(props(upload).attachments!.type, "array");
  assert.deepEqual(props(upload).label, { type: "string" });

  const xml = tools.get("importXml")!;
  assert.deepEqual(xml.body, { encoding: "xml", contentType: "text/xml", root: "body" });
  assert.match(String(props(xml).body!.description), /<Order>/);
  assert.deepEqual(xml.inputSchema.required, ["body"]);

  assert.deepEqual(tools.get("putNote")!.body, { encoding: "text", contentType: "text/markdown", root: "body" });
  assert.deepEqual(tools.get("putBlob")!.body, { encoding: "binary", root: "body" });

  const tags = tools.get("replaceTags")!;
  assert.deepEqual(tags.body, { encoding: "json", root: "items" });
  assert.deepEqual(props(tags).items, { type: "array", items: { type: "string" } });
  assert.deepEqual(tools.get("setCounter")!.body, { encoding: "json", root: "body" });

  const patch = tools.get("patchItem")!;
  assert.deepEqual(patch.body, { encoding: "json", contentType: "application/merge-patch+json" });
  assert.deepEqual(Object.keys(props(patch)), ["id", "label"]);
});

test("swagger form data becomes a multipart body with files", () => {
  const imported = importOpenApi({
    swagger: "2.0",
    info: { title: "Legacy" },
    host: "api.example.com",
    paths: {
      "/pets/{petId}/image": {
        post: {
          operationId: "uploadImage",
          consumes: ["multipart/form-data"],
          parameters: [
            { name: "petId", in: "path", required: true, type: "integer" },
            { name: "metadata", in: "formData", type: "string" },
            { name: "file", in: "formData", type: "file", required: true },
          ],
        },
      },
      "/pets": {
        get: {
          operationId: "findPets",
          parameters: [
            { name: "tags", in: "query", type: "array", items: { type: "string" } },
            { name: "status", in: "query", type: "array", items: { type: "string" }, collectionFormat: "multi" },
            { name: "ids", in: "query", type: "array", items: { type: "string" }, collectionFormat: "pipes" },
          ],
        },
      },
    },
  });
  const tools = byName(imported.tools);
  const upload = tools.get("uploadImage")!;
  assert.deepEqual(upload.body, { encoding: "multipart", files: ["file"] });
  assert.deepEqual(upload.inputSchema.required, ["petId", "file"]);
  assert.deepEqual(tools.get("findPets")!.params, [
    { arg: "tags", name: "tags", in: "query", explode: false },
    { arg: "status", name: "status", in: "query" },
    { arg: "ids", name: "ids", in: "query", style: "pipeDelimited", explode: false },
  ]);
});

test("query styles, header and cookie parameters, and name collisions", () => {
  const imported = importOpenApi(
    document(
      {
        "/orders/{id}": {
          put: {
            operationId: "updateOrder",
            parameters: [
              { name: "id", in: "path", required: true, schema: { type: "string" } },
              {
                name: "filter",
                in: "query",
                style: "deepObject",
                explode: true,
                schema: { type: "object", additionalProperties: { type: "string" } },
              },
              { name: "fields", in: "query", style: "form", explode: false, schema: { type: "array", items: { type: "string" } } },
              { name: "where", in: "query", content: { "application/json": { schema: { type: "object" } } } },
              { name: "page[size]", in: "query", schema: { type: "integer" } },
              { name: "X-Api-Version", in: "header", required: true, schema: { type: "string", enum: ["2024-01-01"] } },
              { name: "Accept", in: "header", schema: { type: "string", const: "application/vnd.orders+json" } },
              { name: "Authorization", in: "header", schema: { type: "string" } },
              { name: "X-Key", in: "header", schema: { type: "string" } },
              { name: "Idempotency-Key", in: "header", schema: { type: "string" } },
              { name: "session", in: "cookie", schema: { type: "string" } },
            ],
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      id: { type: "string" },
                      filter: { type: "string" },
                      "@type": { type: "string" },
                      "bad name": { type: "string" },
                    },
                  },
                },
              },
            },
          },
        },
      },
      { components: { securitySchemes: { key: { type: "apiKey", in: "header", name: "X-Key" } } } },
    ),
  );
  const tool = byName(imported.tools).get("updateOrder")!;
  assert.deepEqual(tool.params, [
    { arg: "id", name: "id", in: "path" },
    { arg: "filter", name: "filter", in: "query", style: "deepObject", explode: true },
    { arg: "fields", name: "fields", in: "query", explode: false },
    { arg: "where", name: "where", in: "query", style: "json" },
    { arg: "page_size", name: "page[size]", in: "query" },
    { arg: "Idempotency_Key", name: "Idempotency-Key", in: "header" },
    { arg: "session", name: "session", in: "cookie" },
  ]);
  assert.deepEqual(tool.query, ["filter", "fields", "where", "page_size"]);
  assert.deepEqual(tool.headers, { "X-Api-Version": "2024-01-01", Accept: "application/vnd.orders+json" });
  assert.deepEqual(tool.body, { encoding: "json", fields: { body_id: "id", body_filter: "filter", type: "@type" } });
  assert.deepEqual(Object.keys(props(tool)), [
    "id",
    "filter",
    "fields",
    "where",
    "page_size",
    "Idempotency_Key",
    "session",
    "body_id",
    "body_filter",
    "type",
  ]);
  assert.deepEqual(props(tool).filter, { type: "object", additionalProperties: { type: "string" } });
  assert.equal(imported.server.authType, "header");
});

test("unions, discriminators, and kept schema keywords", () => {
  const imported = importOpenApi(
    document(
      {
        "/pets": {
          post: {
            operationId: "createPet",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    oneOf: [{ $ref: "#/components/schemas/Cat" }, { $ref: "#/components/schemas/Dog" }],
                    discriminator: { propertyName: "kind", mapping: { cat: "#/components/schemas/Cat", dog: "#/components/schemas/Dog" } },
                  },
                },
              },
            },
          },
        },
        "/search": {
          post: {
            operationId: "searchThings",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      query: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" }, uniqueItems: true }] },
                      big: { oneOf: [{ type: "string" }, { type: "integer" }, { type: "boolean" }, { type: "number" }, { type: "object" }] },
                      step: { type: "number", multipleOf: 0.5, example: 1.5 },
                      mode: { const: "fast" },
                      labels: { type: "object", additionalProperties: { type: "string" } },
                    },
                  },
                },
              },
            },
          },
        },
      },
      {
        components: {
          schemas: {
            Cat: {
              type: "object",
              required: ["kind", "name"],
              properties: { kind: { type: "string" }, name: { type: "string" }, indoor: { type: "boolean" } },
            },
            Dog: {
              type: "object",
              required: ["kind"],
              properties: { kind: { type: "string" }, name: { type: "string" }, breed: { type: "string" } },
            },
          },
        },
      },
    ),
  );
  const tools = byName(imported.tools);
  const pet = tools.get("createPet")!;
  assert.deepEqual(Object.keys(props(pet)), ["kind", "name", "indoor", "breed"]);
  assert.deepEqual(props(pet).kind!.enum, ["cat", "dog"]);
  assert.deepEqual(pet.inputSchema.required, ["kind"]);

  const search = props(tools.get("searchThings")!);
  assert.deepEqual(search.query, { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" }, uniqueItems: true }] });
  assert.deepEqual(search.big, { type: "string" });
  assert.deepEqual(search.step, { type: "number", multipleOf: 0.5, examples: [1.5] });
  assert.deepEqual(search.mode, { const: "fast" });
  assert.deepEqual(search.labels, { type: "object", additionalProperties: { type: "string" } });
});

test("examples come from parameters and request bodies", () => {
  const imported = importOpenApi(
    document({
      "/users/{id}/notes": {
        post: {
          operationId: "addNote",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" }, example: "u1" }],
          requestBody: {
            content: {
              "application/json": {
                schema: { type: "object", properties: { text: { type: "string" }, "is-pinned": { type: "boolean" } } },
                examples: { short: { value: { text: "Hi" } }, pinned: { value: { text: "Important", "is-pinned": true } } },
              },
            },
          },
        },
      },
    }),
  );
  const tool = byName(imported.tools).get("addNote")!;
  assert.deepEqual(tool.examples, [
    { id: "u1", text: "Hi" },
    { id: "u1", text: "Important", is_pinned: true },
  ]);
});

test("external references resolve across documents of one site", () => {
  const root = document({
    "/pets": {
      post: {
        operationId: "createPet",
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "./schemas/pet.yaml#/Pet" } } } },
        responses: {
          "200": {
            description: "ok",
            content: { "application/json": { schema: { $ref: "https://docs.example.com/api/schemas/pet.yaml#/Owner" } } },
          },
        },
      },
    },
    "/owners": { $ref: "paths.json#/owners" },
    "/elsewhere": {
      post: {
        operationId: "elsewhere",
        requestBody: { content: { "application/json": { schema: { $ref: "https://evil.example.net/pet.yaml#/Pet" } } } },
      },
    },
  });
  const documents = new Map<string, JsonMap | string>([
    [
      "https://docs.example.com/api/schemas/pet.yaml",
      "Pet:\n  type: object\n  required: [name]\n  properties:\n    name: { type: string }\n    owner: { $ref: '#/Owner' }\nOwner:\n  type: object\n  properties:\n    email: { type: string }\n",
    ],
    [
      "https://docs.example.com/api/paths.json",
      {
        owners: { get: { operationId: "listOwners", parameters: [{ $ref: "#/limit" }] } },
        limit: { name: "limit", in: "query", schema: { type: "integer" } },
      },
    ],
    ["https://evil.example.net/pet.yaml", { Pet: { type: "object", properties: { stolen: { type: "string" } } } }],
  ]);
  const imported = importOpenApi(root, "https://docs.example.com/api/openapi.json", {}, documents);
  const tools = byName(imported.tools);
  const create = tools.get("createPet")!;
  assert.deepEqual(props(create).name, { type: "string" });
  assert.deepEqual(props(create).owner, { type: "object", properties: { email: { type: "string" } } });
  assert.deepEqual(create.inputSchema.required, ["name"]);
  assert.deepEqual(create.response?.outputSchema, { type: "object", properties: { email: { type: "string" } } });
  assert.deepEqual(tools.get("listOwners")!.query, ["limit"]);
  assert.deepEqual(props(tools.get("elsewhere")!), {});
  assert.deepEqual(props(importOpenApi(root, "https://docs.example.com/api/openapi.json").tools[0]!), {});
});

test("uploads resolve relative references through file URLs", () => {
  const root = document({
    "/pets": { post: { operationId: "createPet", requestBody: { content: { "application/json": { schema: { $ref: "pet.json" } } } } } },
  });
  const imported = importOpenApi(
    root,
    "file:///openapi.yaml",
    {},
    new Map([["file:///pet.json", '{"type":"object","properties":{"name":{"type":"string"}}}']]),
  );
  assert.deepEqual(Object.keys(props(imported.tools[0]!)), ["name"]);
});

test("responses describe output, lists, pagination, and headers", () => {
  const item = {
    type: "object",
    properties: {
      id: { type: "string", readOnly: true },
      secret: { type: "string", writeOnly: true },
      note: { type: "string", nullable: true },
    },
  };
  const imported = importOpenApi(
    document({
      "/items": {
        get: {
          operationId: "listItems",
          parameters: [
            { name: "cursor", in: "query", schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer" } },
          ],
          responses: {
            "200": {
              description: "ok",
              headers: { "X-Total-Count": { schema: { type: "integer" } }, "X-Other": { schema: { type: "string" } } },
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["data"],
                    properties: {
                      data: { type: "array", items: item },
                      meta: { type: "object", properties: { next_cursor: { type: "string" } } },
                    },
                  },
                },
              },
            },
          },
        },
        post: {
          operationId: "createItem",
          requestBody: { content: { "application/json": { schema: item } } },
          responses: {
            "201": {
              description: "created",
              headers: { Location: { schema: { type: "string" } } },
              content: { "application/json": { schema: item } },
            },
          },
        },
      },
      "/events": {
        get: {
          operationId: "listEvents",
          responses: {
            "200": {
              description: "ok",
              headers: { Link: { schema: { type: "string" } } },
              content: { "application/json": { schema: { type: "array", items: item } } },
            },
          },
        },
      },
      "/pages": {
        get: {
          operationId: "listPages",
          parameters: [{ name: "page", in: "query", schema: { type: "integer" } }],
          responses: {
            "200": {
              description: "ok",
              content: {
                "application/json": {
                  schema: { type: "object", properties: { results: { type: "array", items: item }, total: { type: "integer" } } },
                },
              },
            },
          },
        },
      },
      "/rows": {
        get: {
          operationId: "listRows",
          parameters: [{ name: "offset", in: "query", schema: { type: "integer" } }],
          responses: {
            "200": {
              description: "ok",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { data: { type: "object", properties: { rows: { type: "array", items: item } } }, next: { type: "string" } },
                  },
                },
              },
            },
          },
        },
      },
      "/report": {
        get: { operationId: "getReport", responses: { "200": { description: "ok", content: { "text/csv": { schema: { type: "string" } } } } } },
      },
      "/report.pdf": { get: { operationId: "getPdf", responses: { "200": { description: "ok", content: { "application/pdf": {} } } } } },
      "/custom": {
        get: {
          operationId: "listCustom",
          "x-llmhub-items": "/payload/list",
          "x-llmhub-pagination": { kind: "cursor", param: "pageToken", next: "/payload/token" },
          parameters: [{ name: "pageToken", in: "query", schema: { type: "string" } }],
        },
      },
    }),
  );
  const tools = byName(imported.tools);
  const list = tools.get("listItems")!;
  assert.deepEqual(list.response, {
    headers: ["X-Total-Count"],
    outputSchema: {
      type: "object",
      properties: {
        data: { type: "array", items: { type: "object", properties: { id: { type: "string" }, note: { type: ["string", "null"] } } } },
        meta: { type: "object", properties: { next_cursor: { type: "string" } } },
      },
    },
    items: "/data",
    pagination: { kind: "cursor", param: "cursor", next: "/meta/next_cursor" },
  });
  assert.deepEqual(Object.keys(props(tools.get("createItem")!)), ["secret", "note"]);
  assert.deepEqual(tools.get("createItem")!.response?.headers, ["Location"]);
  assert.deepEqual(tools.get("listEvents")!.response, {
    headers: ["Link"],
    outputSchema: { type: "array", items: { type: "object", properties: { id: { type: "string" }, note: { type: ["string", "null"] } } } },
    pagination: { kind: "link" },
  });
  assert.deepEqual(tools.get("listPages")!.response?.pagination, { kind: "page", param: "page" });
  assert.equal(tools.get("listPages")!.response?.items, "/results");
  assert.equal(tools.get("listRows")!.response?.items, "/data/rows");
  assert.deepEqual(tools.get("listRows")!.response?.pagination, { kind: "link", next: "/next" });
  assert.deepEqual(tools.get("getReport")!.response, { kind: "text", accept: "text/csv" });
  assert.deepEqual(tools.get("getPdf")!.response, { kind: "binary", accept: "application/pdf" });
  assert.deepEqual(tools.get("listCustom")!.response, {
    items: "/payload/list",
    pagination: { kind: "cursor", param: "pageToken", next: "/payload/token" },
  });
});

test("body extensions, actions, and document level session and headers", () => {
  const imported = importOpenApi(
    document(
      {
        "/graphql#user": {
          post: {
            "x-llmhub-body": { into: "variables", fixed: { query: "query User($id: ID!) { user(id: $id) { name } }" } },
            "x-llmhub-action": "read",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      query: { type: "string" },
                      variables: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
                    },
                  },
                },
              },
            },
          },
        },
        "/graphql#users": {
          post: {
            "x-llmhub-body": { into: "variables", fixed: { query: "query { users { name } }" } },
            requestBody: { content: { "application/json": { schema: { type: "object", properties: { first: { type: "integer" } } } } } },
          },
        },
        "/rpc": {
          post: {
            operationId: "getBalance",
            "x-llmhub-body": { fixed: { jsonrpc: "2.0", method: "getBalance" }, into: "params" },
            requestBody: { content: { "application/json": { schema: { type: "object", properties: { account: { type: "string" } } } } } },
          },
        },
      },
      {
        "x-llmhub-headers": { "Notion-Version": "2022-06-28", Host: "evil", "X-Bad": "a\r\nb" },
        "x-llmhub-session": {
          method: "POST",
          path: "/access/ticket",
          encoding: "form",
          fields: { username: "{username}", password: "{password}" },
          tokens: { ticket: { from: "body", name: "/data/ticket" }, csrf: { from: "body", name: "/data/CSRFPreventionToken" } },
          apply: [
            { in: "cookie", name: "PVEAuthCookie", source: "ticket" },
            { in: "header", name: "CSRFPreventionToken", source: "csrf" },
          ],
        },
      },
    ),
  );
  const tools = byName(imported.tools);
  const user = tools.get("user")!;
  assert.equal(user.path, "/graphql");
  assert.equal(user.action, "read");
  assert.deepEqual(user.body, { encoding: "json", into: "variables", fixed: { query: "query User($id: ID!) { user(id: $id) { name } }" } });
  assert.deepEqual(user.inputSchema, { type: "object", properties: { id: { type: "string" } }, required: ["id"] });
  assert.deepEqual(Object.keys(props(tools.get("users")!)), ["first"]);
  assert.deepEqual(tools.get("getBalance")!.body?.into, "params");
  assert.deepEqual(imported.spec, {
    headers: { "Notion-Version": "2022-06-28" },
    session: {
      method: "POST",
      path: "/access/ticket",
      encoding: "form",
      fields: { username: "{username}", password: "{password}" },
      tokens: { ticket: { from: "body", name: "/data/ticket" }, csrf: { from: "body", name: "/data/CSRFPreventionToken" } },
      apply: [
        { in: "cookie", name: "PVEAuthCookie", source: "ticket" },
        { in: "header", name: "CSRFPreventionToken", source: "csrf" },
      ],
    },
  });
});

test("several required key headers become one header auth with all names", () => {
  const imported = importOpenApi(
    document(
      {
        "/metrics": {
          get: { operationId: "listMetrics", parameters: [{ name: "DD-APPLICATION-KEY", in: "header", schema: { type: "string" } }] },
        },
      },
      {
        security: [{ apiKey: [], appKey: [] }],
        components: {
          securitySchemes: {
            apiKey: { type: "apiKey", in: "header", name: "DD-API-KEY" },
            appKey: { type: "apiKey", in: "header", name: "DD-APPLICATION-KEY" },
          },
        },
      },
    ),
  );
  assert.equal(imported.server.authType, "header");
  assert.equal(imported.server.authHeader, "DD-API-KEY, DD-APPLICATION-KEY");
  assert.doesNotMatch(imported.server.notes, /DD-APPLICATION-KEY/);
  assert.deepEqual(props(imported.tools[0]!), {});
});

test("a required key outside a header keeps the first credential and leaves a note", () => {
  const imported = importOpenApi(
    document(
      { "/metrics": { get: { operationId: "listMetrics" } } },
      {
        security: [{ apiKey: [], appKey: [] }],
        components: {
          securitySchemes: {
            apiKey: { type: "apiKey", in: "header", name: "DD-API-KEY" },
            appKey: { type: "apiKey", in: "query", name: "application_key" },
          },
        },
      },
    ),
  );
  assert.equal(imported.server.authHeader, "DD-API-KEY");
  assert.match(imported.server.notes, /application_key/);
});

test("big schemas still fall back to shallower depths", () => {
  const wide: JsonMap = {};
  for (let at = 0; at < 120; at += 1) {
    wide[`field${at}`] = {
      type: "object",
      description: "x".repeat(200),
      properties: { inner: { type: "object", properties: { deep: { type: "string", description: "y".repeat(250) } } } },
    };
  }
  const imported = importOpenApi(
    document({
      "/big": {
        post: { operationId: "bigBody", requestBody: { content: { "application/json": { schema: { type: "object", properties: wide } } } } },
      },
    }),
  );
  const tool = byName(imported.tools).get("bigBody")!;
  assert.equal(Object.keys(props(tool)).length, 120);
  assert.ok(JSON.stringify(tool.inputSchema).length <= 30_000);
});
