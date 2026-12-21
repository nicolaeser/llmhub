import "./support/recorded-db";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { fileURLToPath } from "node:url";
import { APP_API_CATALOG } from "@/lib/app-api/catalog";
import {
  exampleRequestBody,
  OPENAPI_PATHS,
  openApiPathParams,
  resolveTryTarget,
} from "@/lib/gateway/endpoints/openapi";

const root = fileURLToPath(new URL("../..", import.meta.url));
const app = path.join(root, "src/app");
const SURFACES = ["api/v1", "api/subscription", "api/mgmt", "api/app"] as const;
const APP_CATCH_ALL = path.join("api", "app", "v1", "[...path]");
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.name === "route.ts" && !path.dirname(full).endsWith(APP_CATCH_ALL)) out.push(full);
  }
  return out;
}

function fileToPath(file: string): string {
  const rel = path.relative(app, path.dirname(file)).split(path.sep).join("/");
  return `/${rel.replace(/\[(?:\.\.\.)?([^\]]+)\]/g, "{$1}")}`;
}

test("OPENAPI_PATHS covers every src/app/api/v1, src/app/api/subscription, src/app/api/mgmt, and src/app/api/app route method", async () => {
  const expected = new Set<string>();
  for (const file of SURFACES.flatMap((surface) => walk(path.join(app, surface)))) {
    const handlers = (await import(file)) as Record<string, unknown>;
    for (const method of METHODS) {
      if (typeof handlers[method] === "function") expected.add(`${method} ${fileToPath(file)}`);
    }
  }
  const actual = new Set(OPENAPI_PATHS.map((p) => `${p.method} ${p.path}`));
  assert.deepEqual([...actual].sort(), [...expected].sort());
});

test("resolveTryTarget fills path params and rejects unknown routes", () => {
  assert.deepEqual(openApiPathParams("/api/v1/models/{id}"), ["id"]);
  assert.deepEqual(resolveTryTarget("GET", "/api/v1/models/{id}", { id: "auto" }), {
    ok: true,
    method: "GET",
    path: "/api/v1/models/auto",
  });
  assert.deepEqual(resolveTryTarget("GET", "/api/v1/models/{id}", {}), {
    ok: false,
    error: "MISSING_PARAM",
  });
  assert.deepEqual(resolveTryTarget("POST", "/api/v1/not-a-route", {}), {
    ok: false,
    error: "UNKNOWN_ENDPOINT",
  });
  assert.equal(exampleRequestBody("GET", "/api/v1/models", "gpt"), null);
  assert.match(
    exampleRequestBody("POST", "/api/v1/chat/completions", "gpt") ?? "",
    /"model": "gpt"/,
  );
  assert.match(
    exampleRequestBody("POST", "/api/subscription/v1/chat/completions", "gpt") ?? "",
    /"model": "gpt"/,
  );
  assert.match(exampleRequestBody("POST", "/api/mgmt/keys", "gpt") ?? "", /"alias": "ci-pipeline"/);
  assert.equal(exampleRequestBody("POST", "/api/mgmt/unknown", "gpt"), null);
  assert.deepEqual(resolveTryTarget("GET", "/api/app/v1/notifications", {}), { ok: false, error: "UNKNOWN_ENDPOINT" });
});

test("the app API surface is the catalog: same operations, same summaries, style app", () => {
  const app = OPENAPI_PATHS.filter((row) => row.style === "app");
  assert.deepEqual(
    app.map((row) => `${row.method} ${row.path} ${row.summary}`).sort(),
    APP_API_CATALOG.map((entry) => `${entry.method} /api/app/v1${entry.path} ${entry.summary}`).sort(),
  );
  assert.ok(OPENAPI_PATHS.filter((row) => row.path.startsWith("/api/app/")).every((row) => row.style === "app"));
});

test("chat completions, Responses, and Messages document the session affinity headers", () => {
  const affinity = OPENAPI_PATHS.filter((row) => row.headers?.some((header) => header.name === "x-session-affinity"));
  const documented = affinity.map((row) => `${row.method} ${row.path}`);
  assert.deepEqual(documented.sort(), [
    "POST /api/v1/chat/completions",
    "POST /api/v1/messages",
    "POST /api/v1/responses",
  ]);
  for (const row of affinity) {
    assert.deepEqual(row.headers, [
      { name: "x-session-affinity", direction: "request" },
      { name: "x-llmhub-deployment", direction: "response" },
    ]);
  }
});

test("System One documents image and long context opt-ins and uses the selected alias", () => {
  const row = OPENAPI_PATHS.find((entry) => entry.path === "/api/v1/systemone");
  assert.deepEqual(row?.headers, [
    { name: "typesafe-danger-zone-images", direction: "request" },
    { name: "typesafe-danger-zone-long-context", direction: "request" },
  ]);
  assert.match(exampleRequestBody("POST", "/api/v1/systemone", "triage") ?? "", /"model": "triage"/);
});
