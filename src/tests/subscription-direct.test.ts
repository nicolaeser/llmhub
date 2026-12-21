import { API_KEY, gateway, gatewayRequest, resetGateway, UPSTREAM } from "./support/gateway-harness";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { GateError } from "@/lib/gateway/errors";
import { isRouterError } from "@/lib/gateway/core";
import { costOf } from "@/lib/gateway/billing/cost";
import { estimateCost } from "@/lib/gateway/billing/cost-cap";
import { routeCatalogFacts } from "@/lib/gateway/catalog/model-context";
import { codexCatalog } from "@/lib/gateway/catalog/codex-catalog";
import { pricedModels } from "@/lib/gateway/catalog/model-pricing";
import { withDeployment } from "@/lib/gateway/dispatch/chat";
import { forwardToModel } from "@/lib/gateway/dispatch/upstream";
import { extraNameEntries, gatewayDiscoveryEntries, modelEntries } from "@/lib/gateway/endpoints/models-route";
import { forgetModelNames } from "@/lib/gateway/routing/name-route";
import { effectivePool, listedIn, subscriptionDirectModel } from "@/lib/gateway/routing/route-pool";
import { loadGroup } from "@/lib/gateway/routing/runtime";
import { modelGroupCreateSchema, modelGroupPatchSchema } from "@/schemas/app/models";
import { GET as listSubscriptionModels } from "@/app/api/subscription/v1/models/route";
import { GET as retrieveSubscriptionModel } from "@/app/api/subscription/v1/models/[id]/route";
import { GET as listApiModels } from "@/app/api/v1/models/route";
import { POST as subscriptionChat } from "@/app/api/subscription/v1/chat/completions/route";
import type { JsonMap, Principal } from "@/types/gateway";
import type { PublicModel } from "@/types/models";

type FakeRoute = {
  id: string;
  kind: string;
  internal?: boolean;
  costInput?: number;
  costOutput?: number;
  discovered?: unknown[];
};

function groupRow(alias: string, routes: FakeRoute[], extra: Record<string, unknown> = {}) {
  return {
    alias,
    enabled: true,
    vendor: "qwen",
    displayName: "",
    strategy: "priority",
    billingMode: "routed",
    priceInput: 0,
    priceOutput: 0,
    priceTimeZone: "UTC",
    priceWindows: [],
    overflowGroup: "",
    numRetries: 0,
    fallbackGroups: [],
    variants: [],
    extraNames: [],
    subscriptionDirect: false,
    mergeSystemMessages: false,
    sessionAffinity: false,
    deployments: routes.map((route) => ({
      id: route.id,
      kind: route.kind,
      baseUrl: UPSTREAM,
      model: alias,
      weight: 1,
      costInput: route.costInput ?? 0,
      costOutput: route.costOutput ?? 0,
      providerId: `provider-${route.id}`,
      provider: {
        id: `provider-${route.id}`,
        kind: route.kind,
        baseUrl: UPSTREAM,
        apiKey: "test-key",
        zdr: false,
        retentionDays: null,
        region: "",
        noTraining: false,
        enabled: true,
        restricted: false,
        internal: route.internal ?? false,
        assignments: [],
        login: { status: "active" },
        discovered: route.discovered ?? [],
      },
    })),
    ...extra,
  };
}

function getRequest(url: string): Request {
  return new Request(`http://hub.local${url}`, { headers: { authorization: `Bearer ${API_KEY}` } });
}

function seedGroups() {
  resetGateway();
  forgetModelNames();
  gateway.groups.clear();
  for (const row of [
    groupRow(
      "qwen4-35b-a3b",
      [
        {
          id: "ollama-qwen",
          kind: "openai_compat",
          costInput: 0,
          costOutput: 0,
          discovered: [
            {
              id: "qwen4-35b-a3b",
              name: "qwen4-35b-a3b",
              ownedBy: "qwen",
              contextLength: 131_072,
              costInputPer1k: 0,
              costOutputPer1k: 0,
              priceSource: "none",
            },
          ],
        },
      ],
      {
        displayName: "Qwen 4 35B",
        extraNames: ["qwen-local"],
        subscriptionDirect: true,
        billingMode: "custom",
        priceInput: 0,
        priceOutput: 0,
      },
    ),
    groupRow("paid-direct", [{ id: "openai-paid", kind: "openai", costInput: 0.002, costOutput: 0.006 }], {
      strategy: "least_inflight",
      subscriptionDirect: true,
      variants: ["fast"],
    }),
    groupRow("api-only", [{ id: "openai-only", kind: "openai", costInput: 0.002, costOutput: 0.006 }], {
      extraNames: ["api-alias"],
      subscriptionDirect: false,
    }),
    groupRow("internal-direct", [{ id: "internal-embed", kind: "openai_compat", internal: true }], { subscriptionDirect: true }),
    groupRow(
      "mixed-direct",
      [
        { id: "sub-seat", kind: "codex" },
        { id: "api-seat", kind: "openai", costInput: 0.003, costOutput: 0.009 },
      ],
      { subscriptionDirect: true },
    ),
    groupRow("grok-build", [{ id: "supergrok", kind: "grok_build" }]),
  ]) {
    gateway.groups.set(row.alias, row);
  }
}

test("subscriptionDirect helpers classify API-only, mixed, and internal models accurately", () => {
  assert.equal(subscriptionDirectModel({ pools: ["api"], subscriptionDirect: true }), true);
  assert.equal(subscriptionDirectModel({ pools: ["api", "internal"], subscriptionDirect: true }), true);
  assert.equal(subscriptionDirectModel({ pools: ["api"], subscriptionDirect: false }), false);
  assert.equal(subscriptionDirectModel({ pools: ["api"] }), false);
  assert.equal(subscriptionDirectModel({ pools: ["subscription", "api"], subscriptionDirect: true }), false);
  assert.equal(subscriptionDirectModel({ pools: ["internal"], subscriptionDirect: true }), false);
  assert.equal(subscriptionDirectModel({ pools: [], subscriptionDirect: true }), false);

  assert.equal(listedIn({ pools: ["api"], subscriptionDirect: true }, "subscription"), true);
  assert.equal(listedIn({ pools: ["api"], subscriptionDirect: false }, "subscription"), false);
  assert.equal(listedIn({ pools: ["internal"], subscriptionDirect: true }, "subscription"), false);
  assert.equal(listedIn({ pools: ["api"], subscriptionDirect: true }, "api"), true);

  assert.equal(effectivePool("subscription", [{ kind: "openai_compat" }], true), "api");
  assert.equal(effectivePool("subscription", [{ kind: "openai_compat" }], false), "subscription");
  assert.equal(effectivePool("subscription", [{ kind: "codex" }, { kind: "openai" }], true), "subscription");
  assert.equal(
    effectivePool("subscription", [{ kind: "openai_compat", provider: { kind: "openai_compat", internal: true } }], true),
    "subscription",
  );
  assert.equal(effectivePool("api", [{ kind: "openai_compat" }], true), "api");
});

test("subscriptionDirect models appear directly without api/ prefix on /api/subscription/v1/models and discovery", async () => {
  seedGroups();
  const res = await listSubscriptionModels(getRequest("/api/subscription/v1/models"));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { data: JsonMap[] };
  const ids = body.data.map((entry) => String(entry.id));

  assert.ok(ids.includes("qwen4-35b-a3b"), ids.join(","));
  assert.ok(ids.includes("qwen-local"), ids.join(","));
  assert.ok(!ids.includes("api/qwen4-35b-a3b"), ids.join(","));
  assert.ok(!ids.includes("api/qwen-local"), ids.join(","));

  assert.ok(ids.includes("paid-direct"), ids.join(","));
  assert.ok(ids.includes("paid-direct-fast"), ids.join(","));
  assert.ok(!ids.includes("api/paid-direct"), ids.join(","));
  assert.ok(!ids.includes("api/paid-direct-fast"), ids.join(","));

  assert.ok(ids.includes("api/api-only"), ids.join(","));
  assert.ok(ids.includes("api/api-alias"), ids.join(","));
  assert.ok(!ids.includes("api-only"), ids.join(","));

  assert.ok(!ids.includes("internal-direct"), ids.join(","));
  assert.ok(!ids.includes("api/internal-direct"), ids.join(","));

  assert.ok(ids.includes("mixed-direct"), ids.join(","));
  assert.ok(ids.includes("api/mixed-direct"), ids.join(","));

  const qwen = body.data.find((entry) => entry.id === "qwen4-35b-a3b")!;
  assert.equal(qwen.route, "api");
  assert.equal(qwen.display_name, "Qwen 4 35B");
  assert.deepEqual(qwen.pricing, { prompt: "0", completion: "0" });

  const qwenLocal = body.data.find((entry) => entry.id === "qwen-local")!;
  assert.equal(qwenLocal.route, "api");
  assert.equal(qwenLocal.display_name, "Qwen 4 35B (qwen-local)");

  const paid = body.data.find((entry) => entry.id === "paid-direct")!;
  assert.equal(paid.route, "api");
  assert.deepEqual(paid.pricing, { prompt: "0.000002", completion: "0.000006" });

  const paidFast = body.data.find((entry) => entry.id === "paid-direct-fast")!;
  assert.equal(paidFast.route, "api");
  assert.equal(paidFast.variant, "fast");
  assert.equal(paidFast.display_name, "paid-direct (Fast)");

  const mixedSub = body.data.find((entry) => entry.id === "mixed-direct")!;
  assert.equal(mixedSub.route, "subscription");
  const mixedApi = body.data.find((entry) => entry.id === "api/mixed-direct")!;
  assert.equal(mixedApi.route, "api");

  const discoveryRes = await listSubscriptionModels(getRequest("/api/subscription/v1/models?limit=1000"));
  const discoveryIds = ((await discoveryRes.json()) as { data: { id: string }[] }).data.map((entry) => entry.id);
  assert.ok(discoveryIds.includes("anthropic/qwen4-35b-a3b"), discoveryIds.join(","));
  assert.ok(discoveryIds.includes("anthropic/qwen-local"), discoveryIds.join(","));
  assert.ok(!discoveryIds.includes("anthropic/api/qwen4-35b-a3b"), discoveryIds.join(","));
  assert.ok(discoveryIds.includes("anthropic/api/api-only"), discoveryIds.join(","));
  assert.ok(!discoveryIds.some((id) => id.includes("internal-direct")), discoveryIds.join(","));

  const apiRes = await listApiModels(getRequest("/api/v1/models"));
  const apiBody = (await apiRes.json()) as { data: JsonMap[] };
  const apiIds = apiBody.data.map((entry) => String(entry.id));
  assert.ok(apiIds.includes("qwen4-35b-a3b") && apiIds.includes("qwen-local") && apiIds.includes("api-only"), apiIds.join(","));
  assert.equal(
    apiBody.data.some((entry) => "route" in entry),
    false,
  );
});

test("retrieveModelRoute serves direct, extra-name, anthropic/, and explicit api/ IDs for subscriptionDirect models", async () => {
  seedGroups();
  const fetchModel = async (id: string) =>
    retrieveSubscriptionModel(getRequest(`/api/subscription/v1/models/${encodeURIComponent(id)}`), {
      params: Promise.resolve({ id }),
    });

  for (const id of [
    "qwen4-35b-a3b",
    "qwen-local",
    "anthropic/qwen4-35b-a3b",
    "anthropic/qwen-local",
    "api/qwen4-35b-a3b",
    "api/qwen-local",
    "anthropic/api/qwen-local",
    "paid-direct-fast",
    "api/paid-direct-fast",
  ]) {
    const res = await fetchModel(id);
    assert.equal(res.status, 200, id);
    const json = (await res.json()) as { id: string; route: string };
    assert.equal(json.id, id);
    assert.equal(json.route, "api");
  }

  assert.equal((await fetchModel("api-only")).status, 404);
  assert.equal((await fetchModel("api/api-only")).status, 200);
  assert.equal((await fetchModel("api/grok-build")).status, 404);
  assert.equal((await fetchModel("internal-direct")).status, 404);
  assert.equal((await fetchModel("api/internal-direct")).status, 404);
});

test("routing on /api/subscription/v1 dispatches subscriptionDirect models to API deployments while keeping guards intact", async () => {
  seedGroups();
  const pick = async (dep: { id: string }) => dep.id;
  const surface = { pool: "subscription" as const };

  assert.equal((await withDeployment(["qwen4-35b-a3b"], {}, pick, surface)).result, "ollama-qwen");
  assert.equal((await withDeployment(["qwen-local"], {}, pick, surface)).result, "ollama-qwen");
  assert.equal((await withDeployment(["anthropic/qwen-local"], {}, pick, surface)).result, "ollama-qwen");
  assert.equal((await withDeployment(["api/qwen4-35b-a3b"], {}, pick, surface)).result, "ollama-qwen");
  assert.equal((await withDeployment(["api/qwen-local"], {}, pick, surface)).result, "ollama-qwen");

  await assert.rejects(
    withDeployment(["api-only"], {}, pick, surface),
    (err: unknown) =>
      err instanceof GateError && err.status === 404 && err.message === "model api-only has no subscription route; use api/api-only",
  );
  assert.equal((await withDeployment(["api/api-only"], {}, pick, surface)).result, "openai-only");

  await assert.rejects(withDeployment(["internal-direct"], {}, pick, surface), (err: unknown) => isRouterError(err, "unknown_group"));
  await assert.rejects(withDeployment(["api/internal-direct"], {}, pick, surface), (err: unknown) => isRouterError(err, "unknown_group"));

  assert.equal((await withDeployment(["mixed-direct"], {}, pick, surface)).result, "sub-seat");
  assert.equal((await withDeployment(["api/mixed-direct"], {}, pick, surface)).result, "api-seat");

  const connectPrincipal: Principal = {
    actor: "connect",
    teamId: "",
    orgId: "",
    userId: "",
    memberId: "",
    models: [],
    routeLimits: {},
    pool: "subscription",
    connect: { shareId: "s1", accountId: "a1", usageCeiling: 0, pool: "subscription", model: "qwen4-35b-a3b" },
  };
  await assert.rejects(
    withDeployment(["qwen4-35b-a3b"], {}, pick, { pool: "subscription", principal: connectPrincipal }),
    (err: unknown) => err instanceof GateError && err.status === 404 && err.message === "model qwen4-35b-a3b has no subscription route",
  );

  const subCaller: Principal = {
    actor: "u1",
    teamId: "",
    orgId: "",
    userId: "u1",
    memberId: "",
    models: [],
    routeLimits: {},
    pool: "subscription",
  };
  const forwarded = await forwardToModel(
    ["qwen-local"],
    subCaller,
    "/chat/completions",
    { model: "qwen-local", messages: [] },
    { pool: "subscription" },
  );
  assert.equal(forwarded.depId, "ollama-qwen");

  gateway.upstream.length = 0;
  const chatRes = await subscriptionChat(
    gatewayRequest("/api/subscription/v1/chat/completions", {
      model: "qwen-local",
      messages: [{ role: "user", content: "hi" }],
    }),
  );
  assert.equal(chatRes.status, 200);
  assert.equal(gateway.upstream.length, 1);
  assert.equal(gateway.upstream[0]!.url, `${UPSTREAM}/chat/completions`);
});

test("subscriptionDirect requests bill at the routed API deployment price and never silently zero out paid APIs", async () => {
  seedGroups();
  const paidGroup = await loadGroup("paid-direct");
  const freeGroup = await loadGroup("qwen4-35b-a3b");
  const paidDep = paidGroup.mapped[0]!;
  const freeDep = freeGroup.mapped[0]!;

  const estimatedPaid = estimateCost(paidDep, paidGroup, { model: "paid-direct" }, { prompt: 1000, completion: 1000 }, new Date());
  assert.equal(estimatedPaid, 0.008);
  assert.equal(costOf(paidDep, { prompt_tokens: 1000, completion_tokens: 1000 }), 0.008);

  const estimatedFree = estimateCost(freeDep, freeGroup, { model: "qwen4-35b-a3b" }, { prompt: 1000, completion: 1000 }, new Date());
  assert.equal(estimatedFree, 0);
  assert.equal(
    costOf(
      freeDep,
      { prompt_tokens: 1000, completion_tokens: 1000 },
      {
        mode: "custom",
        price: { cost_input_per_1k: 0, cost_output_per_1k: 0 },
      },
    ),
    0,
  );
});

test("catalog facts and Codex catalog expose context windows and speeds for subscriptionDirect models under subscription", async () => {
  seedGroups();
  const discovered = (id: string, contextLength: number, serviceTiers?: string[]) => [
    {
      id,
      name: id,
      ownedBy: "x",
      contextLength,
      costInputPer1k: 0,
      costOutputPer1k: 0,
      priceSource: "none",
      ...(serviceTiers ? { serviceTiers } : {}),
    },
  ];
  const facts = routeCatalogFacts([
    {
      alias: "qwen4-35b-a3b",
      extraNames: ["qwen-local"],
      subscriptionDirect: true,
      deployments: [
        {
          kind: "openai",
          model: "qwen4-35b-a3b",
          provider: { kind: "openai", internal: false, discovered: discovered("qwen4-35b-a3b", 131_072, ["priority"]) },
        },
      ],
    },
    {
      alias: "api-only",
      subscriptionDirect: false,
      deployments: [
        {
          kind: "openai",
          model: "api-only",
          provider: { kind: "openai", internal: false, discovered: discovered("api-only", 65_536, ["priority"]) },
        },
      ],
    },
  ]);

  assert.equal(facts.windows.subscription.get("qwen4-35b-a3b"), 131_072);
  assert.equal(facts.windows.subscription.get("qwen-local"), 131_072);
  assert.deepEqual(facts.speeds.subscription.get("qwen4-35b-a3b"), ["fast"]);
  assert.equal(facts.windows.subscription.has("api-only"), false);
  assert.equal(facts.speeds.subscription.has("api-only"), false);

  const created = new Date("2026-12-07T08:00:00Z");
  const models: PublicModel[] = await pricedModels(created);
  const aliases = modelEntries(models, "subscription", () => true, created, { extraNames: false });
  const named = extraNameEntries(models, "subscription", () => true, created);
  const catalog = codexCatalog(aliases, "subscription", facts, named);
  const entries = catalog.models as JsonMap[];
  const qwen = entries.find((entry) => entry.slug === "qwen4-35b-a3b")!;
  assert.equal(qwen.context_window, 131_072);
  assert.equal(qwen.visibility, "list");
  assert.deepEqual(qwen.additional_speed_tiers, ["fast"]);
  const qwenLocal = entries.find((entry) => entry.slug === "qwen-local")!;
  assert.equal(qwenLocal.context_window, 131_072);
  assert.equal(qwenLocal.visibility, "hide");
  assert.equal(
    entries.some((entry) => entry.slug === "api/qwen4-35b-a3b"),
    false,
  );
  assert.deepEqual(
    gatewayDiscoveryEntries(modelEntries(models, "subscription", () => true, created))
      .map((entry) => entry.id)
      .filter((id) => String(id).includes("qwen")),
    ["anthropic/qwen4-35b-a3b", "anthropic/qwen-local"],
  );
});

test("app model group schemas accept subscriptionDirect", () => {
  assert.equal(modelGroupCreateSchema.parse({ alias: "qwen", subscriptionDirect: true }).subscriptionDirect, true);
  assert.deepEqual(modelGroupPatchSchema.parse({ subscriptionDirect: false }), { subscriptionDirect: false });
  assert.equal(modelGroupPatchSchema.safeParse({ subscriptionDirect: "yes" }).success, false);
});
