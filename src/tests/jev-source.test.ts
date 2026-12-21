import assert from "node:assert/strict";
import { test } from "bun:test";
import { adoptedJevSettings, legacyJev } from "@/lib/bootstrap/jev-source";
import { jevEndpointTarget, jevStatusCode, jevTransportCode } from "@/lib/gateway/catalog/jev-endpoint";
import { DEFAULT_JEV_SETTINGS, jevEndpointFor, legacyJevSource } from "@/lib/gateway/catalog/jev-source";
import { jevAnswer, jevFingerprint, jevVerdict, JEV_PROBE_TASK } from "@/lib/gateway/catalog/jev";
import { resolveJevInput } from "@/lib/settings/catalog";
import { normalizeJev } from "@/lib/settings/enterprise";
import type { JevSettings } from "@/types/model-catalog";

const KEY = ["sk", "or", "jev"].join("-");
const settings = (patch: Partial<JevSettings>): JevSettings => ({ ...DEFAULT_JEV_SETTINGS, enabled: true, ...patch });
const input = (patch: Record<string, unknown>) => ({
  enabled: true,
  model: "jev-latest",
  api_key: "",
  clear_api_key: false,
  ...patch,
});

test("legacy Jev settings map to an explicit source by their key and base URL", () => {
  assert.equal(legacyJevSource(KEY, ""), "system_one");
  assert.equal(legacyJevSource(KEY, "https://openrouter.ai/api/v1/"), "system_one");
  assert.equal(legacyJevSource("", "https://openrouter.ai/api/v1"), "system_one");
  assert.equal(legacyJevSource("", "https://jev.example.test"), "custom");
  assert.equal(legacyJevSource(KEY, "http://10.0.0.7:8080"), "custom");
  assert.equal(legacyJevSource("", ""), "provider");

  assert.deepEqual(normalizeJev({ enabled: true, model: "jev-latest", api_key: KEY }), {
    enabled: true,
    source: "system_one",
    model: "jev-latest",
    alias: "",
    api_key: KEY,
    base_url: "",
    internal: false,
  });
  assert.deepEqual(normalizeJev({ enabled: true, model: "acme/decider", base_url: "http://10.0.0.7:8080/" }), {
    enabled: true,
    source: "custom",
    model: "acme/decider",
    alias: "",
    api_key: "",
    base_url: "http://10.0.0.7:8080",
    internal: true,
  });
  assert.deepEqual(normalizeJev({ enabled: false, model: "Jev-Private" }), {
    enabled: false,
    source: "provider",
    model: "Jev-Private",
    alias: "jev-private",
    api_key: "",
    base_url: "",
    internal: false,
  });
  assert.deepEqual(normalizeJev(undefined), DEFAULT_JEV_SETTINGS);
});

test("stored Jev sources keep only the fields that belong to them", () => {
  assert.deepEqual(normalizeJev({ enabled: true, source: "system_one", model: "", api_key: KEY, base_url: "https://x.test", internal: true }), {
    enabled: true,
    source: "system_one",
    model: "jev-latest",
    alias: "",
    api_key: KEY,
    base_url: "",
    internal: false,
  });
  assert.equal(normalizeJev({ source: "custom", base_url: "https://x.test", internal: true }).internal, true);
  assert.equal(normalizeJev({ source: "custom", base_url: "https://x.test" }).internal, false);
  const provider = normalizeJev({ source: "provider", alias: " Jev-Private ", base_url: "https://x.test", internal: true });
  assert.equal(provider.alias, "jev-private");
  assert.equal(provider.base_url, "https://x.test");
  assert.equal(provider.internal, false);
  assert.equal(normalizeJev({ source: "nonsense", api_key: KEY }).source, "system_one");
});

test("the boot adoption parks an unroutable legacy alias on a disabled System One source", () => {
  const sealed = "enc:sealed-value";
  assert.equal(legacyJev({ catalog_jev: { source: "custom" } }), null);
  assert.equal(legacyJev({}), null);
  assert.equal(legacyJev("[]"), null);
  const aliasOnly = { enabled: true, model: "Jev-Private", api_key: "" };
  assert.deepEqual(legacyJev({ catalog_jev: aliasOnly }), aliasOnly);
  assert.deepEqual(adoptedJevSettings(aliasOnly, true), {
    enabled: true,
    source: "provider",
    model: "Jev-Private",
    alias: "jev-private",
    api_key: "",
    base_url: "",
    internal: false,
  });
  assert.deepEqual(adoptedJevSettings(aliasOnly, false), {
    enabled: false,
    source: "system_one",
    model: "Jev-Private",
    alias: "jev-private",
    api_key: "",
    base_url: "",
    internal: false,
  });
  assert.deepEqual(adoptedJevSettings({ enabled: true, model: "jev-latest", api_key: sealed }, false), {
    enabled: true,
    source: "system_one",
    model: "jev-latest",
    alias: "",
    api_key: sealed,
    base_url: "",
    internal: false,
  });
  assert.deepEqual(adoptedJevSettings({ enabled: true, model: "acme/decider", api_key: sealed, base_url: "https://jev.example.test/" }, false), {
    enabled: true,
    source: "custom",
    model: "acme/decider",
    alias: "",
    api_key: sealed,
    base_url: "https://jev.example.test",
    internal: true,
  });
});

test("a stored key stays bound to the endpoint it was entered for", () => {
  const systemOne = settings({ source: "system_one", api_key: KEY });
  assert.throws(() => resolveJevInput(input({ source: "custom", base_url: "https://jev.example.test" }), systemOne), /JEV_KEY_REENTER/);
  assert.equal(resolveJevInput(input({ source: "provider", alias: "jev-private" }), systemOne).api_key, KEY);
  assert.equal(resolveJevInput(input({}), systemOne).api_key, KEY);
  const moved = resolveJevInput(input({ source: "custom", base_url: "https://jev.example.test", api_key: "fresh" }), systemOne);
  assert.deepEqual([moved.source, moved.base_url, moved.api_key, moved.internal], ["custom", "https://jev.example.test", "fresh", false]);
  const cleared = resolveJevInput(input({ source: "custom", base_url: "https://jev.example.test", clear_api_key: true }), systemOne);
  assert.equal(cleared.api_key, "");

  const custom = settings({ source: "custom", base_url: "https://jev.example.test", api_key: KEY, internal: true });
  assert.throws(() => resolveJevInput(input({ source: "system_one" }), custom), /JEV_KEY_REENTER/);
  assert.throws(() => resolveJevInput(input({ base_url: "https://other.example.test" }), custom), /JEV_KEY_REENTER/);
  const same = resolveJevInput(input({ base_url: "https://jev.example.test/" }), custom);
  assert.deepEqual([same.base_url, same.api_key, same.internal], ["https://jev.example.test", KEY, true]);
  const viaProvider = resolveJevInput(input({ source: "provider", alias: "Jev-Private" }), custom);
  assert.deepEqual(
    [viaProvider.base_url, viaProvider.api_key, viaProvider.alias, viaProvider.internal],
    ["https://jev.example.test", KEY, "jev-private", false],
  );
  assert.throws(() => resolveJevInput(input({ source: "system_one" }), viaProvider), /JEV_KEY_REENTER/);
  const privateHost = settings({ source: "custom", base_url: "http://10.0.0.7:8080", internal: true });
  assert.equal(resolveJevInput(input({}), privateHost).internal, true);
  assert.throws(() => resolveJevInput(input({ internal: false }), privateHost), /JEV_URL_PRIVATE/);
  assert.equal(resolveJevInput(input({ source: "custom", base_url: "http://127.0.0.1:9000", internal: true }), settings({})).internal, true);
});

test("only the System One default carries OpenRouter attribution, and only System One ignores private access", () => {
  const systemOne = jevEndpointTarget(settings({ source: "system_one", api_key: KEY, base_url: "https://ignored.test", internal: true }));
  assert.equal(systemOne.url, "https://openrouter.ai/api/v1/systemone");
  assert.equal(systemOne.internal, false);
  assert.equal(systemOne.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(systemOne.headers["X-Title"], "LLM Hub");
  assert.ok(systemOne.headers["HTTP-Referer"]);

  const custom = jevEndpointTarget(settings({ source: "custom", base_url: "http://10.0.0.7:8080/api", internal: true }));
  assert.equal(custom.url, "http://10.0.0.7:8080/api/v1/systemone");
  assert.equal(custom.internal, true);
  assert.deepEqual(Object.keys(custom.headers).sort(), ["Accept", "Content-Type"]);
  assert.equal(
    jevEndpointTarget(settings({ source: "custom", base_url: "https://jev.test/v1/", api_key: KEY })).headers.Authorization,
    `Bearer ${KEY}`,
  );

  assert.equal(jevEndpointFor(""), "https://openrouter.ai/api/v1/systemone");
  assert.equal(jevEndpointFor("https://jev.test/v1/"), "https://jev.test/v1/systemone");
  assert.equal(jevEndpointFor("https://jev.test"), "https://jev.test/v1/systemone");
});

test("Jev failures map to precise codes", () => {
  assert.deepEqual([401, 402, 403, 404, 405, 408, 429, 500, 504].map(jevStatusCode), [
    "JEV_AUTH",
    "JEV_CREDITS",
    "JEV_AUTH",
    "JEV_NOT_FOUND",
    "JEV_NOT_FOUND",
    "JEV_TIMEOUT",
    "JEV_RATE_LIMITED",
    "JEV_FAILED",
    "JEV_TIMEOUT",
  ]);
  const failed = (cause: unknown) => new TypeError("fetch failed", { cause });
  assert.equal(jevTransportCode(failed(Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" }))), "JEV_DNS");
  assert.equal(jevTransportCode(failed(Object.assign(new Error("cert"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }))), "JEV_TLS");
  assert.equal(jevTransportCode(failed(Object.assign(new Error("alt"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }))), "JEV_TLS");
  assert.equal(jevTransportCode(failed(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))), "JEV_UNREACHABLE");
  assert.equal(jevTransportCode(failed(Object.assign(new Error("slow"), { code: "UND_ERR_CONNECT_TIMEOUT" }))), "JEV_TIMEOUT");
  assert.equal(jevTransportCode(Object.assign(new Error("aborted"), { name: "TimeoutError" })), "JEV_TIMEOUT");
});

test("the probe answer is read even when Jev picks none, and the fingerprint follows every routing field", () => {
  const none = { answers: { same_model: { choice: "none", probabilities: { none: 0.8 } } } };
  assert.deepEqual(jevAnswer(none), { alias: "none", confidence: 0.8 });
  assert.equal(jevVerdict(JEV_PROBE_TASK, none), null);
  assert.equal(jevAnswer({ choices: [] }), null);
  const base = settings({ source: "custom", base_url: "https://jev.test" });
  const prints = new Set(
    [base, { ...base, internal: true }, { ...base, source: "system_one" as const }, { ...base, alias: "x" }, { ...base, model: "y" }].map(
      jevFingerprint,
    ),
  );
  assert.equal(prints.size, 5);
});

test("endpoint redirects are re-checked, keep POST only for 307 and 308, and drop the key across origins", async () => {
  const { postJevEndpoint } = await import("@/lib/gateway/catalog/jev-endpoint");
  const realFetch = globalThis.fetch;
  const calls: { url: string; headers: Record<string, string> }[] = [];
  let route: (url: string) => Response = () => Response.json({});
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
    return route(url);
  }) as typeof fetch;
  const answer = { answers: { same_model: { choice: "none", probabilities: { none: 1 } } } };
  const target = jevEndpointTarget(settings({ source: "custom", base_url: "https://jev.example.test", api_key: KEY }));
  const redirect = (status: number, location: string) => new Response(null, { status, headers: { location } });
  try {
    route = (url) => (url.includes("jev.example.test") ? redirect(307, "http://10.0.0.5/v1/systemone") : Response.json(answer));
    await assert.rejects(postJevEndpoint(target, {}, 5_000), (err: Error & { code?: string }) => err.code === "JEV_URL_BLOCKED");
    assert.equal(calls.length, 1);

    calls.length = 0;
    route = (url) => (url.includes("jev.example.test") ? redirect(308, "https://mirror.example.test/v1/systemone") : Response.json(answer));
    assert.deepEqual((await postJevEndpoint(target, {}, 5_000)).json, answer);
    assert.deepEqual(
      calls.map((call) => [call.url, call.headers.Authorization ?? ""]),
      [
        ["https://jev.example.test/v1/systemone", `Bearer ${KEY}`],
        ["https://mirror.example.test/v1/systemone", ""],
      ],
    );

    calls.length = 0;
    route = (url) => (url.endsWith("/v1/systemone") && !url.includes("/v2/") ? redirect(307, "/v2/systemone") : Response.json(answer));
    await postJevEndpoint(target, {}, 5_000);
    assert.equal(calls[1]?.headers.Authorization, `Bearer ${KEY}`);

    route = () => redirect(302, "https://jev.example.test/other");
    await assert.rejects(postJevEndpoint(target, {}, 5_000), (err: Error & { code?: string }) => err.code === "JEV_REDIRECT");
    route = () => redirect(307, "https://jev.example.test/v1/systemone");
    await assert.rejects(postJevEndpoint(target, {}, 5_000), (err: Error & { code?: string }) => err.code === "JEV_REDIRECT");
    route = () => new Response("<html>", { status: 200 });
    assert.equal((await postJevEndpoint(target, {}, 5_000)).json, null);
    route = () => Response.json({ error: "no" }, { status: 402 });
    await assert.rejects(
      postJevEndpoint(target, {}, 5_000),
      (err: Error & { code?: string; status?: number }) => err.code === "JEV_CREDITS" && err.status === 402,
    );
    await assert.rejects(
      postJevEndpoint({ ...target, url: "http://192.168.1.4/v1/systemone" }, {}, 5_000),
      (err: Error & { code?: string }) => err.code === "JEV_URL_BLOCKED",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});
