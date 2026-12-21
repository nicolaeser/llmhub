import { API_KEY, gateway, groupRow, MODEL, resetGateway, virtualKeyRow } from "./support/gateway-harness";
import { recordedDb } from "./support/recorded-db";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { GET } from "@/app/api/v1/models/route";
import { loadGroup } from "@/lib/gateway/routing/runtime";
import { fetchProviderModels } from "@/lib/gateway/upstreams/discovery";

const url = "https://hub.test/api/v1/models";
const headers = { authorization: `Bearer ${API_KEY}` };
const sdk = { ...headers, "X-TypeSafe-SDK": "typesafe-js/0.7.0" };

test("System One discovery lists permitted API aliases and keeps decision-only deployments out of automatic chat routing", async () => {
  resetGateway();
  gateway.reply = () =>
    Response.json({
      data: [
        { id: "cloudflare/clef", created: 1790812800, architecture: { output_modalities: ["decisions"] } },
        { id: "dual", architecture: { output_modalities: ["text", "decisions"] } },
      ],
    });
  const discovered = await fetchProviderModels("openrouter", "", "provider-key");
  recordedDb.handlers.ProviderConnection = {
    all: () => [{ id: "router", name: "Router", kind: "openrouter", discovered }],
  };
  function add(alias: string, model: string, kind: string, internal = false) {
    const row = groupRow(alias);
    const providerId = kind === "openrouter" ? "router" : null;
    const route = { ...row.deployments[0], kind, model, providerId, provider: { kind, internal, baseUrl: "" }, groupAlias: alias };
    const names = alias === "triage" ? { extraNames: ["billing", "hidden"], hiddenExtraNames: ["hidden"] } : {};
    gateway.groups.set(alias, { ...row, ...names, deployments: [route] });
    return route;
  }
  const deployments = [
    add("triage", "cloudflare/clef", "openrouter"),
    add("combined", "dual", "openrouter"),
    add("direct", "jev-latest", "typesafe"),
    add("private", "jev-1.14", "typesafe", true),
    ...groupRow(MODEL).deployments,
  ];
  recordedDb.handlers.Deployment = { all: () => deployments };
  assert.equal((await GET(new Request(url, { headers: { "X-TypeSafe-SDK": "js" } }))).status, 401);
  const list = await (await GET(new Request(url, { headers: sdk }))).json();
  assert.deepEqual(list.models.map(({ name }: { name: string }) => name).sort(), ["billing", "combined", "direct", "triage"]);
  assert.deepEqual(
    list.models.find(({ name }: { name: string }) => name === "billing"),
    {
      name: "billing",
      description: "triage",
      release_date: "2026-10-01",
    },
  );
  const filtered = await (await GET(new Request(`${url}?output_modalities=decisions`, { headers }))).json();
  assert.deepEqual(filtered.data.map(({ id }: { id: string }) => id).sort(), ["billing", "combined", "direct", "triage"]);
  const normal = await (await GET(new Request(url, { headers }))).json();
  assert.ok(normal.data.some(({ id }: { id: string }) => id === MODEL));
  gateway.key = virtualKeyRow({ models: ["direct"] });
  const allowed = await (await GET(new Request(url, { headers: sdk }))).json();
  assert.deepEqual(allowed.models, [{ name: "direct", description: "direct", release_date: "" }]);
  const auto = await loadGroup("auto");
  assert.deepEqual(auto.deployments.map((dep) => dep.model).sort(), ["dual", MODEL]);
});
