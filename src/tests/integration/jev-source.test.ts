import assert from "node:assert/strict";
import dns from "node:dns";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { test, afterAll, beforeAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { adoptJevSource, JEV_SOURCE_ADOPTED } from "@/lib/bootstrap/jev-source";
import { jevEndpointTarget, postJevEndpoint } from "@/lib/gateway/catalog/jev-endpoint";
import { DEFAULT_JEV_SETTINGS } from "@/lib/gateway/catalog/jev-source";
import { getEnterprise } from "@/lib/settings/enterprise";
import { loadCatalogSettings, saveCatalogSettings, testJevConnection } from "@/lib/settings/catalog";
import { closeDatabase, ownerSession, uniqueName } from "./support/database";
import { preserveSetting } from "./support/fixtures";

type Seen = { method: string; path: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> };

const REBOUND_HOST = "jevsrc-rebind.example.test";
const STUB_TOKEN = ["stub", "jev", "token"].join("-");
const seen: Seen[] = [];
const answer = {
  answers: { same_model: { type: "choice", choice: "gpt-4o", probabilities: { "gpt-4o": 0.93, none: 0.07 } } },
  usage: { input_tokens: 42, output_tokens: 0 },
};

function reply(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(body === undefined ? "" : JSON.stringify(body));
}

const stub = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    const text = Buffer.concat(chunks).toString("utf8");
    const path = req.url ?? "";
    seen.push({ method: req.method ?? "", path, headers: req.headers, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} });
    if (path === "/v1/systemone" || path === "/provider/v1/systemone") return reply(res, 200, answer);
    if (path === "/hop/v1/systemone") return reply(res, 307, undefined, { location: "/v1/systemone" });
    if (path === "/meta/v1/systemone") return reply(res, 307, undefined, { location: "http://169.254.169.254/v1/systemone" });
    if (path === "/found/v1/systemone") return reply(res, 302, undefined, { location: "/v1/systemone" });
    if (path === "/auth/v1/systemone") return reply(res, 401, { error: { message: "bad key" } });
    if (path === "/empty/v1/systemone") return reply(res, 200, { choices: [] });
    return reply(res, 404, { error: { message: "not here" } });
  });
});

let origin = "";
let closedOrigin = "";
const realLookup = dns.lookup;

beforeAll(async () => {
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  const spare = createServer();
  await new Promise<void>((resolve) => spare.listen(0, "127.0.0.1", resolve));
  closedOrigin = `http://127.0.0.1:${(spare.address() as AddressInfo).port}`;
  await new Promise<void>((resolve) => spare.close(() => resolve()));
  const rebound = ((hostname: string, options: unknown, callback: unknown) => {
    if (hostname !== REBOUND_HOST) return (realLookup as (...args: unknown[]) => void)(hostname, options, callback);
    const done = (typeof options === "function" ? options : callback) as (...args: unknown[]) => void;
    const all = typeof options === "object" && options !== null && (options as { all?: boolean }).all;
    if (all) done(null, [{ address: "127.0.0.1", family: 4 }]);
    else done(null, "127.0.0.1", 4);
  }) as typeof dns.lookup;
  dns.lookup = rebound;
  syncBuiltinESMExports();
});

afterAll(async () => {
  dns.lookup = realLookup;
  syncBuiltinESMExports();
  await new Promise<void>((resolve) => stub.close(() => resolve()));
  await closeDatabase();
});

const custom = (baseUrl: string, patch: Record<string, unknown> = {}) => ({
  enabled: false,
  source: "custom",
  model: "acme/jev",
  alias: "",
  base_url: baseUrl,
  internal: true,
  api_key: "",
  clear_api_key: false,
  ...patch,
});

test("a self-hosted Jev endpoint needs private network access and answers the connection test", async () => {
  const restore = await preserveSetting("enterprise");
  const owner = await ownerSession();
  try {
    await db.orm.public.Setting.upsert({
      create: { key: "enterprise", value: "{}" },
      update: { value: "{}" },
      conflictOn: { key: "enterprise" },
    });
    seen.length = 0;
    await assert.rejects(
      runAsPrincipal(owner, () => testJevConnection(custom(origin, { internal: false }))),
      /JEV_URL_PRIVATE/,
    );
    assert.equal(seen.length, 0);

    const result = await runAsPrincipal(owner, () => testJevConnection(custom(origin, { api_key: STUB_TOKEN })));
    assert.equal(result.answered, true);
    assert.deepEqual([result.source, result.model, result.status, result.code], ["custom", "acme/jev", 200, ""]);
    assert.deepEqual(result.answer, { alias: "gpt-4o", confidence: 0.93 });
    assert.ok(result.latencyMs >= 0);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.method, "POST");
    assert.equal(seen[0]?.path, "/v1/systemone");
    assert.equal(seen[0]?.headers.authorization, `Bearer ${STUB_TOKEN}`);
    assert.equal(seen[0]?.headers["x-title"], undefined);
    assert.equal(seen[0]?.headers["http-referer"], undefined);
    assert.equal(seen[0]?.body.model, "acme/jev");
    assert.deepEqual(Object.keys((seen[0]?.body.questions as Record<string, unknown>) ?? {}), ["same_model"]);

    const audit = await db.orm.public.GatewayAuditLog.where({ action: "settings.catalog_jev_test", actor: owner.user.id }).firstOrThrow();
    assert.equal(audit.afterJson.includes(STUB_TOKEN), false);
    assert.equal(JSON.parse(audit.afterJson).answered, true);
    assert.equal((await getEnterprise()).catalog_jev?.source, DEFAULT_JEV_SETTINGS.source);

    const code = async (baseUrl: string) => (await runAsPrincipal(owner, () => testJevConnection(custom(baseUrl)))).code;
    assert.equal(await code(`${origin}/hop`), "");
    assert.equal(await code(`${origin}/auth`), "JEV_AUTH");
    assert.equal(await code(`${origin}/empty`), "JEV_INVALID_RESPONSE");
    assert.equal(await code(`${origin}/found`), "JEV_REDIRECT");
    assert.equal(await code(`${origin}/missing`), "JEV_NOT_FOUND");
    assert.equal(await code(closedOrigin), "JEV_UNREACHABLE");
    assert.equal(await code("http://jevsrc-nowhere.invalid"), "JEV_DNS");
    seen.length = 0;
    assert.equal(await code(`${origin}/meta`), "JEV_URL_BLOCKED");
    assert.deepEqual(
      seen.map((row) => row.path),
      ["/meta/v1/systemone"],
    );
  } finally {
    await restore();
  }
});

test("the guarded Jev transport screens every resolved address, not only the URL", async () => {
  const port = new URL(origin).port;
  const rebound = (internal: boolean, scheme: string) =>
    jevEndpointTarget({ ...DEFAULT_JEV_SETTINGS, source: "custom", base_url: `${scheme}://${REBOUND_HOST}:${port}`, internal });
  seen.length = 0;
  await assert.rejects(postJevEndpoint(rebound(false, "https"), {}, 5_000), (err: Error & { code?: string }) => err.code === "JEV_URL_BLOCKED");
  await assert.rejects(postJevEndpoint(rebound(false, "http"), {}, 5_000), (err: Error & { code?: string }) => err.code === "JEV_URL_BLOCKED");
  assert.equal(seen.length, 0);
  const allowed = await postJevEndpoint(rebound(true, "http"), { model: "acme/jev" }, 5_000);
  assert.deepEqual(allowed.json, answer);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.headers.host, `${REBOUND_HOST}:${port}`);
});

test("the provider source asks Jev through a hub alias and lists who serves it", async () => {
  const restore = await preserveSetting("enterprise");
  const owner = await ownerSession();
  const alias = uniqueName("jev").toLowerCase();
  const provider = await db.orm.public.ProviderConnection.create({
    name: uniqueName("jev-host"),
    kind: "openai_compat",
    baseUrl: `${origin}/provider/v1`,
    internal: true,
  });
  try {
    await db.orm.public.ModelGroup.create({
      alias,
      deployments: (relation) => relation.create([{ kind: "openai_compat", providerId: provider.id, model: "acme/jev-served" }]),
    });
    seen.length = 0;
    const input = { enabled: true, source: "provider", model: "jev-latest", alias, api_key: "", clear_api_key: false };
    const result = await runAsPrincipal(owner, () => testJevConnection(input));
    assert.equal(result.answered, true, JSON.stringify(result));
    assert.deepEqual([result.source, result.model, result.code], ["provider", alias, ""]);
    assert.deepEqual(result.answer, { alias: "gpt-4o", confidence: 0.93 });
    assert.deepEqual(
      seen.map((row) => [row.path, row.body.model]),
      [["/provider/v1/systemone", "acme/jev-served"]],
    );

    await assert.rejects(
      runAsPrincipal(owner, () => testJevConnection({ ...input, alias: uniqueName("missing") })),
      /UNKNOWN_MODEL/,
    );
    const saved = await runAsPrincipal(owner, () =>
      saveCatalogSettings({
        catalog_auto_routes: true,
        catalog_min_confidence: 0.9,
        catalog_jev: input,
        vector_stores: { embedding_model: "", embedding_dimensions: 0, ocr_model: "", rerank_model: "" },
      }),
    );
    assert.deepEqual(
      [saved.settings.catalog_jev.source, saved.settings.catalog_jev.alias, saved.settings.catalog_jev.enabled],
      ["provider", alias, true],
    );
    assert.deepEqual(saved.jevProviders[alias], [provider.name]);
    assert.deepEqual((await runAsPrincipal(owner, () => loadCatalogSettings())).jevProviders[alias], [provider.name]);
  } finally {
    await restore();
    await db.orm.public.ModelGroup.where({ alias }).deleteAndCount();
    await db.orm.public.ProviderConnection.where({ id: provider.id }).deleteAndCount();
  }
});

test("the boot adoption gives stored legacy Jev settings an explicit source once", async () => {
  const restore = await preserveSetting("enterprise");
  const restoreMarker = await preserveSetting(JEV_SOURCE_ADOPTED);
  try {
    const write = (value: unknown) =>
      db.orm.public.Setting.upsert({
        create: { key: "enterprise", value: JSON.stringify(value) },
        update: { value: JSON.stringify(value) },
        conflictOn: { key: "enterprise" },
      });
    const stored = async () =>
      (JSON.parse((await db.orm.public.Setting.where({ key: "enterprise" }).firstOrThrow()).value) as { catalog_jev: Record<string, unknown> })
        .catalog_jev;

    await db.orm.public.Setting.where({ key: JEV_SOURCE_ADOPTED }).deleteAndCount();
    await write({ cache_ttl_seconds: 5, catalog_jev: { enabled: true, model: "no-such-jev-alias", api_key: "" } });
    assert.deepEqual(await adoptJevSource(), { source: "system_one" });
    assert.deepEqual(await stored(), {
      enabled: false,
      source: "system_one",
      model: "no-such-jev-alias",
      alias: "no-such-jev-alias",
      api_key: "",
      base_url: "",
      internal: false,
    });
    assert.ok(await db.orm.public.Setting.where({ key: JEV_SOURCE_ADOPTED }).first());

    await write({ catalog_jev: { enabled: true, model: "acme/jev", api_key: "", base_url: `${origin}/` } });
    assert.equal(await adoptJevSource(), null);
    assert.equal((await stored()).source, undefined);

    await db.orm.public.Setting.where({ key: JEV_SOURCE_ADOPTED }).deleteAndCount();
    assert.deepEqual(await adoptJevSource(), { source: "custom" });
    assert.deepEqual(await stored(), {
      enabled: true,
      source: "custom",
      model: "acme/jev",
      alias: "",
      api_key: "",
      base_url: origin,
      internal: true,
    });
  } finally {
    await restore();
    await restoreMarker();
  }
});
