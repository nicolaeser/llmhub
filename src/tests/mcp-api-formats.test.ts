import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { apiFormatOf, convertApiDocument, convertApiValue } from "@/lib/mcp/api-formats";
import { apiDocumentText } from "@/lib/mcp/api-formats/document-text";
import { looksLikeCsdl } from "@/lib/mcp/api-formats/odata";
import { isPostman } from "@/lib/mcp/api-formats/postman";
import { sanitizeExample, secretName, secretValue } from "@/lib/mcp/api-formats/shared";
import { docsCrawlLimits, memoryDocsStore, runDocsCrawl, specUrl } from "@/lib/mcp/docs-crawl";
import { specLike, specsIn } from "@/lib/mcp/docs-discovery";
import { specOperations } from "@/lib/mcp/docs-inventory";
import { importOpenApi, readApiDocument } from "@/lib/mcp/openapi";
import type { JsonMap } from "@/types/gateway";
import type { McpDocsRecord } from "@/types/mcp-docs";
import type { McpFetch } from "@/types/mcp";

const FIXTURES = path.join(process.cwd(), "src/tests/fixtures/mcp-builder-eval");
const AT = String.fromCharCode(64);

function fixture(name: string, file: string): string {
  return readFileSync(path.join(FIXTURES, name, file), "utf8");
}

function map(value: unknown): JsonMap {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "expected an object");
  return value as JsonMap;
}

function operation(document: JsonMap, route: string, verb: string): JsonMap {
  return map(map(map(document.paths)[route])[verb]);
}

function parameterNames(op: JsonMap, place?: string): string[] {
  return (Array.isArray(op.parameters) ? op.parameters : [])
    .map(map)
    .filter((entry) => !place || entry.in === place)
    .map((entry) => String(entry.name));
}

function mediaOf(op: JsonMap): { type: string; schema: JsonMap; example: unknown } {
  const content = map(map(op.requestBody).content);
  const type = Object.keys(content)[0]!;
  const media = map(content[type]);
  return { type, schema: map(media.schema), example: media.example };
}

test("Postman collections become OpenAPI with servers, folders, path variables, bodies, auth, and constant headers", () => {
  const source = fixture("postman-only", "library.postman_collection.json");
  assert.equal(apiFormatOf(source), "postman");
  const document = convertApiDocument(source)!;
  assert.equal(document.openapi, "3.1.0");
  assert.deepEqual(document.servers, [{ url: "https://api.library.example.com/v1" }]);
  assert.deepEqual(map(map(document.components).securitySchemes), { bearerAuth: { type: "http", scheme: "bearer" } });
  assert.deepEqual(document["x-llmhub-headers"], { "Library-Version": "2024-05-01" });
  const list = operation(document, "/books", "get");
  assert.deepEqual(list.tags, ["Books"]);
  assert.deepEqual(parameterNames(list), ["author", "page", "genre"]);
  assert.ok(!parameterNames(list).includes("Library-Version"));
  assert.ok(map(map(list.responses)["200"]).content);
  const get = operation(document, "/books/{bookId}", "get");
  const id = map((get.parameters as unknown[])[0]);
  assert.deepEqual([id.name, id.in, id.required, id.description, id.example], ["bookId", "path", true, "Book id", 7]);
  const create = mediaOf(operation(document, "/books", "post"));
  assert.equal(create.type, "application/json");
  assert.deepEqual(Object.keys(map(create.schema.properties)), ["title", "author", "year"]);
  assert.deepEqual(map(map(create.schema.properties).year), { type: "integer" });
  const cover = mediaOf(operation(document, "/books/{bookId}/cover", "post"));
  assert.equal(cover.type, "multipart/form-data");
  assert.deepEqual(map(map(cover.schema.properties).image), { type: "string", format: "binary" });
  const lend = mediaOf(operation(document, "/loans", "post"));
  assert.equal(lend.type, "application/x-www-form-urlencoded");
  assert.deepEqual(lend.schema.required, ["bookId", "memberId"]);
  assert.ok(map(document.paths)["/loans/{loanId}"]);
});

test("Postman v2.0 shapes: string urls, header strings, object auth, and api key auth", () => {
  const collection = {
    info: { name: "Legacy", schema: "https://schema.getpostman.com/json/collection/v2.0.0/collection.json" },
    auth: { type: "apikey", apikey: { key: "X-Legacy-Key", value: "{{key}}", in: "header" } },
    item: [
      {
        name: "Ping",
        request: { method: "GET", url: "https://legacy.example.com/api/ping?verbose=1", header: "X-Trace: on\nAccept: application/json" },
      },
      { name: "Public status", request: { method: "GET", url: "https://legacy.example.com/api/status", auth: { type: "noauth" } } },
    ],
  };
  const document = convertApiDocument(JSON.stringify(collection))!;
  assert.deepEqual(document.servers, [{ url: "https://legacy.example.com" }]);
  assert.deepEqual(map(map(document.components).securitySchemes).apiKey_X_Legacy_Key_header, {
    type: "apiKey",
    in: "header",
    name: "X-Legacy-Key",
  });
  assert.deepEqual(parameterNames(operation(document, "/api/ping", "get")), ["verbose", "X-Trace"]);
  assert.deepEqual(operation(document, "/api/status", "get").security, []);
  const imported = importOpenApi(document);
  assert.equal(imported.server.authType, "header");
  assert.equal(imported.server.authHeader, "X-Legacy-Key");
});

test("Insomnia v4 exports and v5 YAML collections convert with folders, environments, and auth", () => {
  const v4 = {
    _type: "export",
    __export_format: 4,
    resources: [
      { _id: "wrk_1", _type: "workspace", name: "Garden" },
      { _id: "env_1", _type: "environment", parentId: "wrk_1", data: { base_url: "https://garden.example.com/api" } },
      { _id: "fld_1", _type: "request_group", parentId: "wrk_1", name: "Plants", authentication: { type: "bearer", token: "{{ _.token }}" } },
      {
        _id: "req_1",
        _type: "request",
        parentId: "fld_1",
        name: "List plants",
        method: "GET",
        url: "{{ _.base_url }}/plants",
        parameters: [{ name: "sun", value: "full" }],
      },
      {
        _id: "req_2",
        _type: "request",
        parentId: "fld_1",
        name: "Water plant",
        method: "POST",
        url: "{{ _.base_url }}/plants/{{ _.plantId }}/water",
        body: { mimeType: "application/json", text: '{"liters": 2}' },
      },
    ],
  };
  const four = convertApiDocument(JSON.stringify(v4))!;
  assert.equal(apiFormatOf(JSON.stringify(v4)), "insomnia");
  assert.deepEqual(four.servers, [{ url: "https://garden.example.com/api" }]);
  assert.deepEqual(operation(four, "/plants", "get").tags, ["Plants"]);
  assert.deepEqual(parameterNames(operation(four, "/plants/{plantId}/water", "post"), "path"), ["plantId"]);
  assert.deepEqual(four.security, [{ bearerAuth: [] }]);
  const v5 = [
    "type: collection.insomnia.rest/5.0",
    "name: Garden v5",
    "environments:",
    "  data:",
    "    host: https://garden.example.com",
    "collection:",
    "  - name: Seeds",
    "    children:",
    '      - url: "{{ _.host }}/seeds/:seedId"',
    "        name: Get seed",
    "        method: GET",
    '      - url: "{{ _.host }}/seeds"',
    "        name: Add seed",
    "        method: POST",
    "        body:",
    "          mimeType: application/x-www-form-urlencoded",
    "          params:",
    "            - name: kind",
    "              value: tomato",
  ].join("\n");
  assert.equal(apiFormatOf(v5), "insomnia");
  const five = convertApiDocument(v5)!;
  assert.equal(map(five.info).title, "Garden v5");
  assert.deepEqual(five.servers, [{ url: "https://garden.example.com" }]);
  assert.deepEqual(parameterNames(operation(five, "/seeds/{seedId}", "get")), ["seedId"]);
  assert.equal(mediaOf(operation(five, "/seeds", "post")).type, "application/x-www-form-urlencoded");
});

test("HAR recordings keep same-host API calls, template ids, merge samples, and never copy secrets", () => {
  const source = fixture("har-only", "session.har");
  assert.equal(apiFormatOf(source), "har");
  const document = convertApiDocument(source)!;
  const text = JSON.stringify(document);
  for (const leaked of [
    "fixture-bearer-value",
    "fixture-cookie-value",
    "fixture-token-value",
    "fixture-query-token",
    "fixture-owner",
    "google-analytics",
    "cdn.other",
    "app.4f9c2b",
  ]) {
    assert.ok(!text.includes(leaked), `${leaked} must not appear`);
  }
  assert.deepEqual(document.servers, [{ url: "https://app.tasks.example.com" }]);
  assert.deepEqual(Object.keys(map(document.paths)).sort(), [
    "/api/projects",
    "/api/projects/{project_id}",
    "/api/projects/{project_id}/tasks",
    "/api/search",
    "/api/tasks/{task_id}",
  ]);
  assert.deepEqual(parameterNames(operation(document, "/api/projects", "get")), ["page", "limit", "q"]);
  assert.deepEqual(parameterNames(operation(document, "/api/search", "get")), ["q"]);
  const create = mediaOf(operation(document, "/api/projects/{project_id}/tasks", "post"));
  assert.deepEqual(Object.keys(map(create.schema.properties)), ["title", "dueDate", "apiToken"]);
  assert.equal(create.example, undefined);
  assert.deepEqual(map(map(create.schema.properties).dueDate), { type: "string", format: "date" });
  assert.deepEqual(map(map(document.components).securitySchemes), { bearerAuth: { type: "http", scheme: "bearer" } });
  assert.ok(!text.includes('"example"'));
});

test("HAR without API traffic converts to nothing", () => {
  const har = {
    log: {
      version: "1.2",
      creator: { name: "test" },
      entries: [
        {
          request: { method: "GET", url: "https://site.example.com/index.html", headers: [] },
          response: { status: 200, content: { mimeType: "text/html" } },
        },
        {
          request: { method: "GET", url: "https://site.example.com/app.js", headers: [] },
          response: { status: 200, content: { mimeType: "application/javascript" } },
        },
      ],
    },
  };
  assert.equal(convertApiDocument(JSON.stringify(har)), null);
});

test("GraphQL SDL becomes one POST operation per field with a fixed query and variables", () => {
  const source = fixture("graphql-sdl", "schema.graphql");
  assert.equal(apiFormatOf(source), "graphql");
  const document = convertApiDocument(source, { url: "https://api.recipes.example.com/graphql" })!;
  assert.deepEqual(document.servers, [{ url: "https://api.recipes.example.com" }]);
  assert.deepEqual(Object.keys(map(document.paths)), [
    "/graphql#recipe",
    "/graphql#recipes",
    "/graphql#searchIngredients",
    "/graphql#createRecipe",
    "/graphql#rateRecipe",
    "/graphql#deleteRecipe",
  ]);
  const recipes = operation(document, "/graphql#recipes", "post");
  assert.equal(recipes.operationId, "list_recipes");
  assert.equal(recipes["x-llmhub-action"], "read");
  assert.equal(recipes["x-llmhub-items"], "/data/recipes");
  const body = map(recipes["x-llmhub-body"]);
  assert.equal(body.into, "variables");
  const query = String(map(body.fixed).query);
  assert.match(
    query,
    /^query recipes\(\$first: Int, \$after: String, \$filter: RecipeFilter\) \{ recipes\(first: \$first, after: \$after, filter: \$filter\) \{ id title minutes difficulty ingredients \{ name grams \} author \{ id name \} \} \}$/,
  );
  const schema = mediaOf(recipes).schema;
  assert.deepEqual(map(map(schema.properties).filter).properties, {
    difficulty: { type: "string", enum: ["EASY", "MEDIUM", "HARD"] },
    maxMinutes: { type: "integer" },
  });
  assert.equal(schema.required, undefined);
  const create = operation(document, "/graphql#createRecipe", "post");
  assert.equal(create["x-llmhub-action"], "write");
  assert.deepEqual(mediaOf(create).schema.required, ["input"]);
  assert.deepEqual(map(map(map(mediaOf(create).schema.properties).input)).required, ["title"]);
  assert.equal(operation(document, "/graphql#deleteRecipe", "post")["x-llmhub-action"], "delete");
  assert.equal(convertApiDocument(source)!.servers, undefined);
  assert.ok(map(convertApiDocument(source)!.paths)["/graphql#recipe"]);
});

test("GraphQL introspection results convert like SDL", () => {
  const named = (name: string, kind = "SCALAR") => ({ kind, name, ofType: null });
  const nonNull = (inner: unknown) => ({ kind: "NON_NULL", name: null, ofType: inner });
  const introspection = {
    data: {
      __schema: {
        queryType: { name: "Root" },
        mutationType: null,
        types: [
          {
            kind: "OBJECT",
            name: "Root",
            fields: [
              {
                name: "planet",
                description: "One planet",
                args: [{ name: "code", type: nonNull(named("String")), defaultValue: null }],
                type: named("Planet", "OBJECT"),
              },
            ],
          },
          {
            kind: "OBJECT",
            name: "Planet",
            fields: [
              { name: "code", args: [], type: nonNull(named("String")) },
              { name: "moons", args: [], type: named("Int") },
            ],
          },
          { kind: "OBJECT", name: "__Schema", fields: [] },
        ],
      },
    },
  };
  const source = JSON.stringify(introspection);
  assert.equal(apiFormatOf(source), "graphql");
  const document = convertApiDocument(source, { url: "https://space.example.com/v2/graphql" })!;
  const planet = operation(document, "/v2/graphql#planet", "post");
  assert.equal(planet.operationId, "get_planet");
  assert.equal(map(map(planet["x-llmhub-body"]).fixed).query, "query planet($code: String!) { planet(code: $code) { code moons } }");
});

test("OData CSDL metadata becomes entity set CRUD, key paths, query options, functions, and actions", () => {
  const source = fixture("odata-csdl", "metadata.xml");
  assert.equal(apiFormatOf(source), "odata");
  const document = convertApiDocument(source, { url: "https://fleet.example.com/odata/v4/$metadata" })!;
  assert.deepEqual(document.servers, [{ url: "https://fleet.example.com/odata/v4" }]);
  assert.deepEqual(Object.keys(map(document.paths)), [
    "/Vehicles",
    "/Vehicles({VehicleID})",
    "/Drivers",
    "/Drivers('{Code}')",
    "/NearestVehicles(Lat={Lat},Lon={Lon})",
    "/ResetFleet",
  ]);
  const list = operation(document, "/Vehicles", "get");
  assert.deepEqual(parameterNames(list), ["$filter", "$select", "$orderby", "$top", "$skip", "$count", "$expand"]);
  assert.equal(list["x-llmhub-items"], "/value");
  assert.deepEqual(list["x-llmhub-pagination"], { kind: "link", next: "/@odata.nextLink" });
  const vehicle = map(map(map(map(map(list.responses)["200"]).content)["application/json"]).schema);
  const fields = map(map(map(vehicle.properties).value).items);
  assert.deepEqual(map(map(fields.properties).Kind), { type: "string", enum: ["Car", "Van", "Truck"] });
  assert.equal(map(map(fields.properties).Plate).description, "License plate & region");
  assert.deepEqual(mediaOf(operation(document, "/Vehicles", "post")).schema.required, ["Plate"]);
  assert.ok(operation(document, "/Vehicles({VehicleID})", "patch"));
  assert.ok(operation(document, "/Drivers('{Code}')", "delete"));
  assert.equal(operation(document, "/NearestVehicles(Lat={Lat},Lon={Lon})", "get")["x-llmhub-action"], "read");
  assert.deepEqual(mediaOf(operation(document, "/ResetFleet", "post")).schema.required, ["Confirm"]);
});

test("OData v2 function imports with an HttpMethod use query parameters", () => {
  const csdl = `<?xml version="1.0"?><edmx:Edmx Version="1.0" xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx"><edmx:DataServices><Schema Namespace="Old"><EntityType Name="Item"><Key><PropertyRef Name="Id"/></Key><Property Name="Id" Type="Edm.String" Nullable="false"/></EntityType><EntityContainer Name="Svc"><EntitySet Name="Items" EntityType="Old.Item"/><FunctionImport Name="Recalculate" m:HttpMethod="POST" xmlns:m="x"><Parameter Name="Scope" Type="Edm.String" Nullable="false"/></FunctionImport></EntityContainer></Schema></edmx:DataServices></edmx:Edmx>`;
  const document = convertApiDocument(csdl)!;
  assert.equal(document.servers, undefined);
  const recalc = operation(document, "/Recalculate", "post");
  assert.deepEqual(recalc.parameters, [{ name: "Scope", in: "query", required: true, schema: { type: "string" } }]);
  assert.ok(map(document.paths)["/Items('{Id}')"]);
});

test("OpenRPC methods post to the endpoint with a fixed JSON-RPC envelope", () => {
  const source = fixture("openrpc", "openrpc.json");
  assert.equal(apiFormatOf(source), "openrpc");
  const document = convertApiDocument(source)!;
  assert.deepEqual(document.servers, [{ url: "https://rpc.node.example.com" }]);
  const block = operation(document, "/v1/jsonrpc#node_getBlock", "post");
  assert.deepEqual(block["x-llmhub-body"], { fixed: { jsonrpc: "2.0", method: "node_getBlock", id: 1 }, into: "params" });
  assert.equal(block["x-llmhub-action"], "read");
  assert.deepEqual(mediaOf(block).schema.required, ["number"]);
  const send = mediaOf(operation(document, "/v1/jsonrpc#node_sendTransaction", "post")).schema;
  assert.deepEqual(send, {
    type: "object",
    properties: { raw: { type: "string", description: "Hex encoded signed transaction." } },
    required: ["raw"],
  });
  assert.equal(operation(document, "/v1/jsonrpc#node_cancelTransaction", "post")["x-llmhub-action"], "delete");
  assert.ok(map(map(document.components).schemas).Block);
  const yaml =
    "openrpc: 1.2.6\ninfo:\n  title: Tiny\n  version: '1'\nmethods:\n  - name: ping\n    params: []\n    result:\n      name: pong\n      schema:\n        type: string\n";
  assert.equal(apiFormatOf(yaml), "openrpc");
  assert.ok(map(convertApiDocument(yaml)!.paths)["/rpc#ping"]);
});

test("detection ignores OpenAPI, prose, markdown with GraphQL samples, unrelated JSON, and HTML", () => {
  const openapi = JSON.stringify({ openapi: "3.1.0", info: { title: "x" }, paths: {} });
  for (const source of [
    openapi,
    "openapi: 3.1.0\ninfo:\n  title: x\npaths: {}\n",
    "# Guide\n\nUse this query:\n\n```graphql\ntype Query { me: User }\n```\n",
    "type Query is the entry point of every GraphQL schema, as this guide explains.",
    JSON.stringify({ name: "package", version: "1.0.0" }),
    "<!doctype html><html><body>Docs</body></html>",
    '<?xml version="1.0"?><urlset><url><loc>https://x.example.com/</loc></url></urlset>',
    "",
  ]) {
    assert.equal(apiFormatOf(source), null, source.slice(0, 40));
    assert.equal(convertApiDocument(source), null);
  }
});

test("bad input never throws and returns null", () => {
  const deep = `${"[".repeat(5_000)}${"]".repeat(5_000)}`;
  for (const source of [
    '{"info": {"name": "x", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/"}, "item": [',
    `{"log": {"version": "1.2", "entries": ${deep}}}`,
    `{"info": {"_postman_id": "1", "name": "x"}, "item": [{"name": "a", "request": {"method": "GET", "url": {"raw": "{{baseUrl}}/a b <script>"}}}]}`,
    "type Query { broken(: Int }",
    "schema { query: Query }\ntype Query { a: Int",
    '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><edmx:Edmx Version="4.0"></edmx:Edmx>',
    '<edmx:Edmx Version="4.0"><edmx:DataServices><Schema>',
    `{"openrpc": "1.0.0", "methods": [null, 1, {"name": "has space"}, {"name": "ok", "params": [{"$ref": "#/components/contentDescriptors/missing"}]}]}`,
    `{"__schema": {"types": [{"kind": "OBJECT", "name": "Query", "fields": [{"name": "loop", "args": [], "type": {"kind": "NON_NULL", "ofType": {"kind": "NON_NULL"}}}]}]}}`,
  ]) {
    assert.doesNotThrow(() => convertApiDocument(source));
  }
  assert.equal(convertApiDocument('{"log": {"entries": [1, 2]}}'), null);
  assert.equal(convertApiDocument(`type Query { a: Int }${" ".repeat(31_000_000)}`), null);
});

test("secret and personal values never become examples", () => {
  assert.ok(secretValue(`Bearer ${"abc".repeat(8)}`));
  assert.ok(secretValue(`eyJhbGciOiJIUzI1NiJ9.${"e30".repeat(4)}.signature`));
  assert.ok(secretValue("0123456789abcdef0123456789abcdef"));
  assert.ok(secretValue(`sk-${"x1".repeat(10)}`));
  assert.ok(!secretValue("2026-01-01T09:00:00Z"));
  assert.ok(!secretValue("draft"));
  assert.ok(secretName("apiToken") && secretName("X-Session") && secretName("client_secret") && secretName("password"));
  assert.ok(!secretName("bookId") && !secretName("title") && !secretName("token_id"));
  const email = `reader${AT}example.com`;
  assert.deepEqual(
    sanitizeExample({
      title: "Solaris",
      password: "hunter2",
      contact: email,
      nested: { access_token: "abc", year: 1961 },
      list: ["a", `Basic ${"Zm9v".repeat(8)}`],
    }),
    {
      title: "Solaris",
      nested: { year: 1961 },
      list: ["a"],
    },
  );
});

test("readApiDocument falls back to the converters so every format imports through importOpenApi", () => {
  const cases: [string, string, string, number][] = [
    ["postman-only", "library.postman_collection.json", "", 6],
    ["har-only", "session.har", "", 7],
    ["graphql-sdl", "schema.graphql", "https://api.recipes.example.com/graphql", 6],
    ["odata-csdl", "metadata.xml", "https://fleet.example.com/odata/v4/$metadata", 5],
    ["openrpc", "openrpc.json", "", 3],
  ];
  for (const [name, file, url, minimum] of cases) {
    const document = readApiDocument(fixture(name, file));
    assert.ok(document, `${name} reads as an API document`);
    const imported = importOpenApi(url ? convertApiDocument(fixture(name, file), { url })! : document, url);
    assert.ok(imported.tools.length >= minimum, `${name}: ${imported.tools.length} tools`);
  }
  const graphql = importOpenApi(
    convertApiDocument(fixture("graphql-sdl", "schema.graphql"), { url: "https://api.recipes.example.com/graphql" })!,
  );
  const recipe = graphql.tools.find((tool) => tool.name === "get_recipe")!;
  assert.equal(recipe.method, "POST");
  assert.equal(recipe.path, "/graphql");
  assert.equal(recipe.action, "read");
  assert.equal(recipe.body?.into, "variables");
  assert.match(String(recipe.body?.fixed?.query), /^query recipe\(\$id: ID!\)/);
  const rpc = importOpenApi(readApiDocument(fixture("openrpc", "openrpc.json"))!);
  assert.deepEqual(rpc.tools.find((tool) => tool.name === "node_get_block")?.body?.fixed, { jsonrpc: "2.0", method: "node_getBlock", id: 1 });
  const postman = importOpenApi(readApiDocument(fixture("postman-only", "library.postman_collection.json"))!);
  assert.equal(postman.tools.find((tool) => tool.name === "lend_book")?.body?.encoding, "form");
  assert.deepEqual(postman.spec?.headers, { "Library-Version": "2024-05-01" });
});

test("apiDocumentText stores converted documents as OpenAPI text and keeps OpenAPI text as is", () => {
  const openapi = fixture("openapi-forms", "openapi.yaml");
  const kept = apiDocumentText(openapi)!;
  assert.deepEqual([kept.format, kept.converted, kept.text], ["openapi", false, openapi]);
  const converted = apiDocumentText(fixture("odata-csdl", "metadata.xml"), "https://fleet.example.com/odata/v4/$metadata")!;
  assert.equal(converted.format, "odata");
  assert.ok(converted.converted);
  assert.deepEqual(readApiDocument(converted.text)!.servers, [{ url: "https://fleet.example.com/odata/v4" }]);
  const fenced = apiDocumentText(`\`\`\`json\n${fixture("openrpc", "openrpc.json")}\n\`\`\``)!;
  assert.equal(fenced.format, "openrpc");
  const har = fixture("har-only", "session.har");
  assert.equal(apiDocumentText(har, "", ["har"]), null);
  assert.ok(!apiDocumentText(har)!.text.includes("fixture-bearer-value"));
  assert.equal(apiDocumentText("just some prose"), null);
});

test("converted operations reach the inventory through specOperations", () => {
  const document = readApiDocument(fixture("postman-only", "library.postman_collection.json"))!;
  const operations = specOperations(document).map((entry) => `${entry.method} ${entry.path}`);
  assert.ok(operations.includes("GET /v1/books/{bookId}"));
  assert.ok(operations.includes("POST /v1/loans"));
});

test("discovery recognizes links to collections, OpenRPC, GraphQL schemas, and OData metadata", () => {
  for (const href of [
    "https://docs.example.com/files/shop.postman_collection.json",
    "https://docs.example.com/postman/collection.json",
    "https://docs.example.com/openrpc.json",
    "https://docs.example.com/schema.graphql",
    "https://docs.example.com/graphql.schema.json",
    "https://svc.example.com/odata/$metadata",
  ]) {
    assert.ok(specLike(new URL(href)), href);
    assert.ok(specUrl(new URL(href)), href);
  }
  for (const href of [
    "https://docs.example.com/guide/graphql.html",
    "https://docs.example.com/recording.har",
    "https://docs.example.com/metadata",
  ]) {
    assert.ok(!specLike(new URL(href)), href);
  }
  const embedded = { props: { pageProps: { collection: JSON.parse(fixture("postman-only", "library.postman_collection.json")) } } };
  const found = specsIn(embedded, "Docs");
  assert.equal(found.length, 1);
  assert.ok(found[0]!.converted);
  assert.equal(map(found[0]!.document.info).title, "Library API");
  assert.equal(convertApiValue(JSON.parse(fixture("har-only", "session.har")), { skip: ["har"] }), null);
});

const ROOT = "https://fleet.example.com";

async function crawlSite(routes: Record<string, { type: string; body: string }>, start: string) {
  const fetchImpl: McpFetch = async (url) => {
    const target = new URL(url);
    const route = routes[`${target.origin}${target.pathname}`];
    if (!route) return new Response("missing", { status: 404, headers: { "content-type": "text/plain" } });
    return new Response(route.body, { status: 200, headers: { "content-type": route.type } });
  };
  const store = memoryDocsStore();
  await runDocsCrawl({
    config: {
      links: [{ url: start, internal: false, crawl: true, auth: "none", name: "", secret: "" }],
      limits: docsCrawlLimits({}),
      respectRobots: false,
      scope: "prefix",
    },
    store,
    deps: { fetchFor: () => fetchImpl, now: Date.now, sleep: async () => {}, random: () => 0.5, documentText: null },
    signal: new AbortController().signal,
  });
  return (url: string) => store.rows.get(url) as McpDocsRecord | undefined;
}

test("crawled metadata and schema files are stored as converted OpenAPI specs, HAR files are not", async () => {
  const page = `<!doctype html><html><head><title>Fleet docs</title></head><body><main><h1>Fleet</h1><p>The service metadata is linked below together with the GraphQL schema and a recorded session for reference.</p><a href="/odata/v4/$metadata">metadata</a> <a href="/docs/schema.graphql">schema</a> <a href="/docs/session.har">recording</a></main></body></html>`;
  const row = await crawlSite(
    {
      [`${ROOT}/docs/index.html`]: { type: "text/html", body: page },
      [`${ROOT}/odata/v4/$metadata`]: { type: "application/xml", body: fixture("odata-csdl", "metadata.xml") },
      [`${ROOT}/docs/schema.graphql`]: { type: "application/graphql", body: fixture("graphql-sdl", "schema.graphql") },
      [`${ROOT}/docs/session.har`]: { type: "application/json", body: fixture("har-only", "session.har") },
    },
    `${ROOT}/docs/index.html`,
  );
  const metadata = row(`${ROOT}/odata/v4/$metadata`);
  assert.deepEqual([metadata?.status, metadata?.kind, metadata?.reason], ["indexed", "spec", "converted_spec"]);
  assert.deepEqual(readApiDocument(metadata!.text!)!.servers, [{ url: `${ROOT}/odata/v4` }]);
  const schema = row(`${ROOT}/docs/schema.graphql`);
  assert.deepEqual([schema?.status, schema?.kind, schema?.reason], ["indexed", "spec", "converted_spec"]);
  assert.deepEqual(readApiDocument(schema!.text!)!.servers, [{ url: ROOT }]);
  const har = row(`${ROOT}/docs/session.har`);
  assert.notEqual(har?.kind === "spec" && har.status === "indexed", true);
  assert.ok(!(har?.text ?? "").includes("fixture-bearer-value"));
});

test("CSDL and Postman detection read the prolog and schema URL strictly and stay fast on hostile input", () => {
  assert.equal(looksLikeCsdl(`<?xml version="1.0"?>\n<!-- generated -->\n<!-- twice --><edmx:Edmx Version="4.0">`), true);
  assert.equal(looksLikeCsdl(`<!-- open comment <edmx:Edmx Version="4.0">`), false);
  assert.equal(looksLikeCsdl(`<root><edmx:Edmx Version="4.0">`), false);
  const started = performance.now();
  assert.equal(looksLikeCsdl(`<!--${"--><!--".repeat(5_000)}`), false);
  assert.ok(performance.now() - started < 200);
  const schemaOnly = (schema: string) => isPostman({ info: { name: "x", schema }, item: [] });
  assert.equal(schemaOnly("https://schema.getpostman.com/json/collection/v2.1.0/collection.json"), true);
  assert.equal(schemaOnly("https://evil.example/?u=schema.getpostman.com/json/collection/v2.1.0/"), false);
});
