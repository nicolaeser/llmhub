import assert from "node:assert/strict";
import { test } from "bun:test";
import { buildHostedRequest, templateAllows } from "@/lib/mcp/hosted";
import { importOpenApi, readApiDocument } from "@/lib/mcp/openapi";
import type { JsonMap } from "@/types/gateway";

const openapi = {
  openapi: "3.1.0",
  info: { title: "Pet Store", description: "Pets and orders.\n\nLonger text." },
  servers: [{ url: "https://{region}.pets.example.com/v1/", variables: { region: { default: "eu" } } }],
  security: [{ key: [] }],
  components: {
    securitySchemes: { token: { type: "http", scheme: "bearer" }, key: { type: "apiKey", in: "header", name: "X-Api-Key" } },
    parameters: { Limit: { name: "limit", in: "query", schema: { type: "integer", maximum: 100 }, description: "Page size" } },
    schemas: {
      Base: { type: "object", properties: { id: { type: "string", readOnly: true }, tag: { type: "string" } } },
      Pet: {
        allOf: [
          { $ref: "#/components/schemas/Base" },
          { type: "object", required: ["name"], properties: { name: { type: "string" }, owner: { $ref: "#/components/schemas/Pet" } } },
        ],
      },
    },
  },
  paths: {
    "/pets": {
      get: { operationId: "listPets", summary: "List pets", parameters: [{ $ref: "#/components/parameters/Limit" }] },
      post: {
        operationId: "createPet",
        summary: "Create a pet",
        parameters: [
          { name: "dry-run", in: "query", schema: { type: "boolean" } },
          { name: "X-Trace", in: "header" },
        ],
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } } },
      },
    },
    "/pets/{pet-id}": {
      parameters: [{ name: "pet-id", in: "path", required: true, schema: { type: "string" } }],
      get: { operationId: "getPet", summary: "Get a pet" },
      delete: { operationId: "deletePet", summary: "Delete a pet" },
      post: { operationId: "archivePet", summary: "Remove a pet from the shop" },
    },
    "/files/{path}%2A": { get: { operationId: "badPath" } },
  },
};

test("readApiDocument accepts JSON and YAML specs and ignores prose", () => {
  assert.equal(readApiDocument(JSON.stringify(openapi))?.openapi, "3.1.0");
  assert.equal(readApiDocument("```json\n" + JSON.stringify(openapi) + "\n```")?.openapi, "3.1.0");
  const yaml = readApiDocument(`swagger: "2.0"
info:
  title: Legacy
host: legacy.example.com
basePath: /api
schemes: [http]
securityDefinitions:
  basic: { type: basic }
paths:
  /items/{id}:
    put:
      operationId: putItem
      parameters:
        - { name: id, in: path, required: true, type: string }
        - { name: body, in: body, schema: { type: object, properties: { label: { type: string } } } }
`);
  assert.equal(yaml?.swagger, "2.0");
  const imported = importOpenApi(yaml!);
  assert.equal(imported.server.baseUrl, "http://legacy.example.com/api");
  assert.equal(imported.server.internal, true);
  assert.equal(imported.server.authType, "basic");
  assert.equal(imported.server.authHeader, "");
  assert.deepEqual(imported.tools[0]!.inputSchema, {
    type: "object",
    properties: { id: { type: "string" }, label: { type: "string" } },
    required: ["id"],
  });
  assert.equal(readApiDocument("# Pets API\n\nGET /pets lists pets."), null);
  assert.equal(readApiDocument('{"name":"not a spec"}'), null);
});

test("importOpenApi turns every operation into a callable tool", () => {
  const imported = importOpenApi(openapi);
  assert.equal(imported.operations, 6);
  assert.deepEqual(imported.server, {
    name: "Pet Store",
    description: "Pets and orders.",
    baseUrl: "https://eu.pets.example.com/v1",
    internal: false,
    authType: "header",
    authHeader: "X-Api-Key",
    notes: "",
  });
  assert.deepEqual(
    imported.tools.map((tool) => [tool.name, tool.method, tool.path, tool.action]),
    [
      ["listPets", "GET", "/pets", "read"],
      ["createPet", "POST", "/pets", "write"],
      ["getPet", "GET", "/pets/{pet_id}", "read"],
      ["archivePet", "POST", "/pets/{pet_id}", "delete"],
      ["deletePet", "DELETE", "/pets/{pet_id}", "delete"],
    ],
  );
  const [list, create, get] = imported.tools;
  assert.deepEqual(list!.inputSchema.properties, { limit: { type: "integer", maximum: 100, description: "Page size" } });
  assert.deepEqual(list!.query, ["limit"]);
  assert.deepEqual(create!.query, ["dry_run"]);
  assert.deepEqual(create!.params, [
    { arg: "dry_run", name: "dry-run", in: "query" },
    { arg: "X_Trace", name: "X-Trace", in: "header" },
  ]);
  assert.equal(list!.params, undefined);
  const fields = create!.inputSchema.properties as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(fields).sort(), ["X_Trace", "dry_run", "name", "owner", "tag"]);
  assert.deepEqual(fields.owner, {});
  assert.deepEqual(create!.inputSchema.required, ["name"]);
  assert.deepEqual(get!.inputSchema.required, ["pet_id"]);
  const request = buildHostedRequest(imported.server.baseUrl, create!, { name: "Ada", id: "x" });
  assert.deepEqual(request, {
    url: "https://eu.pets.example.com/v1/pets",
    method: "POST",
    body: '{"name":"Ada"}',
  });
  assert.deepEqual(buildHostedRequest(imported.server.baseUrl, get!, { pet_id: "7" }), {
    url: "https://eu.pets.example.com/v1/pets/7",
    method: "GET",
  });
});

test("builder templates select actions", () => {
  assert.equal(templateAllows("readonly", "write"), false);
  assert.equal(templateAllows("writes", "write"), true);
  assert.equal(templateAllows("writes", "delete"), false);
  assert.equal(templateAllows("full", "delete"), true);
  assert.equal(templateAllows("custom", "delete"), true);
});

const legacy = {
  swagger: "2.0",
  info: { title: "Inventory API" },
  paths: {
    "/v1/item/search/": {
      get: { tags: ["Items"], responses: { 200: { schema: { type: null, items: { $ref: "#/definitions/ItemList" } } } } },
    },
    "/v1/item/": {
      post: {
        tags: ["Items"],
        summary: "Creates an item.",
        parameters: [{ in: "body", name: "body", schema: { $ref: "#/definitions/null" } }],
        responses: { 200: { schema: { type: "boolean", items: { $ref: "#/definitions/PostItem" } } } },
      },
    },
    "/v1/item/{id}": {
      put: {
        tags: ["Items"],
        summary: "Updates an item. Unlock it first.",
        parameters: [
          { name: "id", in: "path", required: true, type: "integer" },
          { in: "body", name: "body", required: true, schema: { $ref: "#/definitions/PutItem" } },
        ],
        responses: { 200: { schema: { type: "boolean", items: { $ref: "#/definitions/PutItem" } } } },
      },
    },
    "/v1/Supplier/viewByName/name/{name}": {
      get: { tags: ["Suppliers"], parameters: [{ name: "name", in: "path", required: true, type: "string" }] },
    },
    "/v1/do/function/GetSupplierByMail": {
      post: {
        tags: ["Suppliers"],
        parameters: [{ in: "body", name: "body", schema: { $ref: "#/definitions/null" } }],
        responses: { 200: { schema: { items: { $ref: "#/definitions/PostItem" } } } },
      },
    },
    "/v1/slot/": { post: { tags: ["Bookings"], responses: { 200: { schema: { items: { $ref: "#/definitions/PostItem" } } } } } },
    "/v1/Slot/": { post: { tags: ["Shifts"], responses: { 200: { schema: { items: { $ref: "#/definitions/PostItem" } } } } } },
    "/v1/slot/search/params[Scheduled]/1": { get: { tags: ["Bookings"] } },
  },
  definitions: {
    ItemList: {
      properties: {
        id: { type: "integer" },
        label: { type: "string", description: "Example: Widget" },
        created: { type: "datetime" },
        tags: { type: "array" },
        odd: { type: "whatever" },
      },
    },
    PostItem: {
      properties: { Success: { type: "boolean" }, Id: { type: "number" }, Message: { type: "string" } },
      required: ["Success", "Id", "Message"],
    },
    PutItem: {
      properties: { id: { type: "integer" }, Success: { type: "boolean" }, Id: { type: "number" }, Message: { type: "string" } },
      required: ["id", "Success", "Id", "Message"],
    },
  },
};

test("importOpenApi names, types, and fills loose legacy specs without inventing required fields", () => {
  const imported = importOpenApi(legacy, "", { hinted: "https://api.example.com" });
  assert.equal(imported.server.baseUrl, "https://api.example.com");
  const byName = new Map(imported.tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(
    [...byName.keys()],
    [
      "item_search",
      "create_item",
      "update_item",
      "supplier_view_by_name",
      "get_supplier_by_mail",
      "create_slot_bookings",
      "create_slot_shifts",
      "slot_search_params_scheduled",
    ],
  );
  assert.equal(byName.get("get_supplier_by_mail")!.action, "read");
  assert.equal(byName.get("item_search")!.title, "Items: GET /v1/item/search/");
  assert.equal(byName.get("slot_search_params_scheduled")!.path, "/v1/slot/search/params[Scheduled]/1");

  const update = byName.get("update_item")!;
  assert.equal(update.title, "Updates an item.");
  assert.deepEqual(update.inputSchema.required, ["id"]);
  assert.equal(update.inputSchema.additionalProperties, true);
  const fields = update.inputSchema.properties as Record<string, JsonMap>;
  assert.deepEqual(Object.keys(fields), ["id", "label", "created", "tags", "odd"]);
  assert.deepEqual(fields.created, { type: "string", format: "date-time" });
  assert.deepEqual(fields.tags, { type: "array", items: {} });
  assert.deepEqual(fields.odd, {});
  assert.match(update.description, /records returned by GET \/v1\/item\/search\//);

  const create = byName.get("create_item")!;
  assert.equal(create.inputSchema.required, undefined);
  assert.deepEqual(Object.keys(create.inputSchema.properties as JsonMap), ["label", "created", "tags", "odd"]);
  const lookup = byName.get("get_supplier_by_mail")!;
  assert.deepEqual(lookup.inputSchema, { type: "object", properties: {}, additionalProperties: true });

  assert.deepEqual(buildHostedRequest(imported.server.baseUrl, lookup, { email: "a@b.example" }), {
    url: "https://api.example.com/v1/do/function/GetSupplierByMail",
    method: "POST",
    body: '{"email":"a@b.example"}',
  });
});

test("an explicit address wins and tool paths never repeat its path", () => {
  const imported = importOpenApi({ ...legacy, host: "vendor.example.com" }, "https://docs.example.com/spec.json", {
    given: "api.example.com/v1/",
  });
  assert.equal(imported.server.baseUrl, "https://api.example.com/v1");
  const update = imported.tools.find((tool) => tool.name === "update_item")!;
  assert.equal(update.path, "/item/{id}");
  assert.deepEqual(buildHostedRequest(imported.server.baseUrl, update, { id: 7 }), { url: "https://api.example.com/v1/item/7", method: "PUT" });
  assert.deepEqual(buildHostedRequest("https://api.example.com/v1", { ...update, path: "/v1/item/{id}" }, { id: 7 }), {
    url: "https://api.example.com/v1/item/7",
    method: "PUT",
  });
  assert.equal(
    importOpenApi({ ...legacy, host: "vendor.example.com" }, "", { hinted: "https://other.example.com" }).server.baseUrl,
    "https://vendor.example.com",
  );
});
