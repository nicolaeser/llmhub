import assert from "node:assert/strict";
import { test } from "bun:test";
import { headerEntries } from "@/lib/mcp/auth";
import { renderHostedRequest } from "@/lib/mcp/hosted";
import { importOpenApi } from "@/lib/mcp/openapi";
import { exportOpenApi } from "@/lib/mcp/openapi-export";
import { authHeaderNames, authNameValid } from "@/schemas/mcp";
import type { HostedTool } from "@/types/mcp";

const KEY = ["key", "value", "one"].join("-");
const SECRET = ["secret", "value", "two"].join("-");

test("header auth accepts up to four distinct header names separated by commas", () => {
  assert.deepEqual(authHeaderNames(" X-Api-Key , X-Api-Secret "), ["X-Api-Key", "X-Api-Secret"]);
  assert.equal(authNameValid("header", "X-Api-Key, X-Api-Secret"), true);
  assert.equal(authNameValid("header", "X-Api-Key, x-api-key"), false);
  assert.equal(authNameValid("header", "X-Api-Key, Content-Type"), false);
  assert.equal(authNameValid("header", "A, B, C, D, E"), false);
  assert.equal(authNameValid("header", "X-Api-Key,"), true);
});

test("several header names take the secret values in order, separated by whitespace", () => {
  assert.deepEqual(headerEntries("X-Api-Key", `${KEY} ${SECRET}`), { "X-Api-Key": `${KEY} ${SECRET}` });
  assert.deepEqual(headerEntries("X-Api-Key, X-Api-Secret", `${KEY}  ${SECRET}\n`), { "X-Api-Key": KEY, "X-Api-Secret": SECRET });
  assert.deepEqual(headerEntries("X-Api-Key, X-Api-Secret", KEY), {});
});

test("OpenAPI security requiring two key headers becomes one header auth with both names and survives export", () => {
  const document = {
    openapi: "3.1.0",
    info: { title: "Pair" },
    servers: [{ url: "https://api.pair.test" }],
    components: {
      securitySchemes: {
        key: { type: "apiKey", in: "header", name: "X-Api-Key" },
        secret: { type: "apiKey", in: "header", name: "X-Api-Secret" },
      },
    },
    security: [{ key: [], secret: [] }],
    paths: { "/items": { get: { operationId: "listItems", responses: { "200": { description: "ok" } } } } },
  };
  const imported = importOpenApi(document);
  assert.equal(imported.server.authType, "header");
  assert.equal(imported.server.authHeader, "X-Api-Key, X-Api-Secret");
  assert.ok(!imported.server.notes.includes("X-Api-Secret"));
  const again = importOpenApi(exportOpenApi(imported.server, { tools: imported.tools }));
  assert.equal(again.server.authHeader, "X-Api-Key, X-Api-Secret");
  const tool = imported.tools[0] as HostedTool;
  const preview = renderHostedRequest("https://api.pair.test", {}, tool, {}, { authType: "header", authHeader: imported.server.authHeader });
  assert.ok(!("error" in preview));
  assert.equal(preview.headers["X-Api-Key"], "<auth>");
  assert.equal(preview.headers["X-Api-Secret"], "<auth>");
});
