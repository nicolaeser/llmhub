import { gateway, gatewayRequest, groupRow, MODEL, resetGateway, UPSTREAM, virtualKeyRow } from "./support/gateway-harness";
import { recordedDb, type DbCall } from "./support/recorded-db";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { codexCatalog } from "@/lib/gateway/catalog/codex-catalog";
import { hiddenExtraNamesOf } from "@/lib/gateway/catalog/model-names";
import { extraNameEntries, gatewayDiscoveryEntries, modelEntries } from "@/lib/gateway/endpoints/models-route";
import { forgetModelNames } from "@/lib/gateway/routing/name-route";
import { modelGroupCreateSchema, modelGroupPatchSchema } from "@/schemas/app/models";
import type { AuthenticatedSession } from "@/types/auth";
import type { JsonMap } from "@/types/gateway";
import type { CatalogFacts, PublicModel } from "@/types/models";

const HEADERS = { authorization: "Bearer sk-hub-test" };
const VISIBLE = "gpt-test-visible";
const HIDDEN = "gpt-test-hidden";

function emptyFacts(): CatalogFacts {
  return {
    windows: { api: new Map(), subscription: new Map(), internal: new Map() },
    speeds: { api: new Map(), subscription: new Map(), internal: new Map() },
  };
}

function publicModel(alias: string, patch: Partial<PublicModel> = {}): PublicModel {
  return {
    alias,
    vendor: "openai",
    displayName: alias,
    tags: [],
    pricing: null,
    subscriptionPricing: null,
    pools: ["api"],
    variants: [],
    extraNames: [],
    hiddenExtraNames: [],
    subscriptionDirect: false,
    ...patch,
  };
}

function claudeGroup(alias: string, extra: Record<string, unknown> = {}) {
  const row = groupRow(alias, extra);
  row.deployments[0]!.kind = "claude";
  return row;
}

function operator(): AuthenticatedSession {
  return {
    error: false,
    sessionId: "",
    user: { id: "u1", username: "ops", orgId: null } as AuthenticatedSession["user"],
    isOwner: false,
    role: null,
    permissions: ["models:manage"],
    secondFactor: "TOTP",
    ipAddress: null,
    userAgent: null,
  };
}

beforeEach(() => {
  resetGateway();
  forgetModelNames();
  gateway.groups.clear();
  gateway.groups.set(MODEL, groupRow(MODEL, { extraNames: [VISIBLE, HIDDEN], hiddenExtraNames: [HIDDEN] }));
});

afterEach(() => {
  gateway.groups.clear();
  gateway.groups.set(MODEL, groupRow(MODEL));
  forgetModelNames();
});

test("hiddenExtraNamesOf normalizes, deduplicates, and intersects with extraNames", () => {
  assert.deepEqual(hiddenExtraNamesOf(" Legacy-A , legacy-b, legacy-a, unknown ", ["legacy-a", "legacy-b"]), [
    "legacy-a",
    "legacy-b",
  ]);
  assert.deepEqual(hiddenExtraNamesOf(["Legacy-A", 42, "gone", ""], ["LEGACY-A", "other"]), ["legacy-a"]);
  assert.deepEqual(hiddenExtraNamesOf(["legacy-a"], []), []);
  assert.deepEqual(hiddenExtraNamesOf(null, ["legacy-a"]), []);
  assert.deepEqual(hiddenExtraNamesOf(undefined, ["legacy-a"]), []);
});

test("modelEntries omits hidden extra names on api, subscription, subscriptionDirect, and Claude discovery", () => {
  const created = new Date("2026-10-01T00:00:00Z");
  const models: PublicModel[] = [
    publicModel("claude-opus-4-6", {
      pools: ["subscription"],
      extraNames: ["claude-opus-5.5", "claude-opus-legacy"],
      hiddenExtraNames: ["claude-opus-legacy"],
    }),
    publicModel("qwen-local", {
      pools: ["api"],
      extraNames: ["qwen-shown", "qwen-hidden"],
      hiddenExtraNames: ["qwen-hidden"],
      subscriptionDirect: true,
    }),
    publicModel("gpt-5", {
      pools: ["api"],
      extraNames: ["gpt-shown", "gpt-hidden"],
      hiddenExtraNames: ["gpt-hidden"],
    }),
  ];
  const all = () => true;

  const apiIds = modelEntries(models, "api", all, created).map((entry) => entry.id);
  assert.deepEqual(apiIds, ["qwen-local", "qwen-shown", "gpt-5", "gpt-shown"]);

  const subIds = modelEntries(models, "subscription", all, created).map((entry) => entry.id);
  assert.deepEqual(subIds, [
    "claude-opus-4-6",
    "claude-opus-5.5",
    "qwen-local",
    "qwen-shown",
    "api/gpt-5",
    "api/gpt-shown",
  ]);

  const noExtraIds = modelEntries(models, "subscription", all, created, { extraNames: false }).map((entry) => entry.id);
  assert.deepEqual(noExtraIds, ["claude-opus-4-6", "qwen-local", "api/gpt-5"]);

  const discoveryIds = gatewayDiscoveryEntries(modelEntries(models, "subscription", all, created)).map((entry) => entry.id);
  assert.equal(discoveryIds.includes("claude-opus-5.5"), true);
  assert.equal(discoveryIds.includes("claude-opus-legacy"), false);
  assert.equal(discoveryIds.includes("anthropic/qwen-shown"), true);
  assert.equal(discoveryIds.includes("anthropic/qwen-hidden"), false);
  assert.equal(discoveryIds.includes("anthropic/api/gpt-shown"), true);
  assert.equal(discoveryIds.includes("anthropic/api/gpt-hidden"), false);
});

test("extraNameEntries and codexCatalog include both listed and hidden extra names as hidden in Codex", () => {
  const created = new Date("2026-10-01T00:00:00Z");
  const models: PublicModel[] = [
    publicModel("claude-opus-4-6", {
      pools: ["subscription"],
      extraNames: ["claude-opus-5.5", "claude-opus-legacy"],
      hiddenExtraNames: ["claude-opus-legacy"],
    }),
    publicModel("qwen-local", {
      pools: ["api"],
      extraNames: ["qwen-shown", "qwen-hidden"],
      hiddenExtraNames: ["qwen-hidden"],
      subscriptionDirect: true,
    }),
  ];
  const all = () => true;
  const aliases = modelEntries(models, "subscription", all, created, { extraNames: false });
  const named = extraNameEntries(models, "subscription", all, created);
  assert.deepEqual(
    named.map((entry) => entry.id),
    ["claude-opus-5.5", "claude-opus-legacy", "qwen-shown", "qwen-hidden"],
  );
  const catalog = codexCatalog(aliases, "subscription", emptyFacts(), named).models as {
    slug: string;
    visibility: string;
  }[];
  const bySlug = new Map(catalog.map((item) => [item.slug, item.visibility]));
  assert.equal(bySlug.get("claude-opus-4-6"), "list");
  assert.equal(bySlug.get("qwen-local"), "list");
  assert.equal(bySlug.get("claude-opus-5.5"), "hide");
  assert.equal(bySlug.get("claude-opus-legacy"), "hide");
  assert.equal(bySlug.get("qwen-shown"), "hide");
  assert.equal(bySlug.get("qwen-hidden"), "hide");
});

test("list routes hide hidden extra names while retrieve routes and chat routing still serve them", async () => {
  gateway.groups.set(
    "claude-opus-4-6",
    claudeGroup("claude-opus-4-6", {
      extraNames: ["claude-opus-5.5", "claude-opus-hidden"],
      hiddenExtraNames: ["claude-opus-hidden"],
    }),
  );
  gateway.groups.set(
    "qwen-direct",
    groupRow("qwen-direct", {
      extraNames: ["qwen-shown", "qwen-hidden"],
      hiddenExtraNames: ["qwen-hidden"],
      subscriptionDirect: true,
    }),
  );

  const apiList = await import("@/app/api/v1/models/route");
  const apiListBody = (await (await apiList.GET(new Request("http://hub.local/api/v1/models", { headers: HEADERS }))).json()) as {
    data: JsonMap[];
  };
  const apiIds = apiListBody.data.map((entry) => String(entry.id));
  assert.equal(apiIds.includes(VISIBLE), true);
  assert.equal(apiIds.includes(HIDDEN), false);
  assert.equal(apiIds.includes("qwen-shown"), true);
  assert.equal(apiIds.includes("qwen-hidden"), false);

  const subList = await import("@/app/api/subscription/v1/models/route");
  const subListBody = (await (
    await subList.GET(new Request("http://hub.local/api/subscription/v1/models", { headers: HEADERS }))
  ).json()) as { data: JsonMap[] };
  const subIds = subListBody.data.map((entry) => String(entry.id));
  assert.equal(subIds.includes("claude-opus-5.5"), true);
  assert.equal(subIds.includes("claude-opus-hidden"), false);
  assert.equal(subIds.includes("qwen-shown"), true);
  assert.equal(subIds.includes("qwen-hidden"), false);
  assert.equal(subIds.includes(`api/${VISIBLE}`), true);
  assert.equal(subIds.includes(`api/${HIDDEN}`), false);

  const subDiscoveryBody = (await (
    await subList.GET(new Request("http://hub.local/api/subscription/v1/models?limit=1000", { headers: HEADERS }))
  ).json()) as { data: JsonMap[] };
  const discoveryIds = subDiscoveryBody.data.map((entry) => String(entry.id));
  assert.equal(discoveryIds.includes("claude-opus-5.5"), true);
  assert.equal(discoveryIds.includes("claude-opus-hidden"), false);

  const apiOne = await import("@/app/api/v1/models/[id]/route");
  const foundApi = await apiOne.GET(new Request(`http://hub.local/api/v1/models/${HIDDEN}`, { headers: HEADERS }), {
    params: Promise.resolve({ id: HIDDEN }),
  });
  assert.equal(foundApi.status, 200);
  assert.equal(((await foundApi.json()) as JsonMap).id, HIDDEN);

  const subOne = await import("@/app/api/subscription/v1/models/[id]/route");
  for (const id of ["claude-opus-hidden", `api/${HIDDEN}`, "qwen-hidden", "api/qwen-hidden"]) {
    const res = await subOne.GET(new Request(`http://hub.local/api/subscription/v1/models/${id}`, { headers: HEADERS }), {
      params: Promise.resolve({ id }),
    });
    assert.equal(res.status, 200, id);
    assert.equal(((await res.json()) as JsonMap).id, id);
  }

  gateway.key = virtualKeyRow({ models: ["claude-opus-4-6"] });
  const denied = await apiOne.GET(new Request(`http://hub.local/api/v1/models/${HIDDEN}`, { headers: HEADERS }), {
    params: Promise.resolve({ id: HIDDEN }),
  });
  assert.equal(denied.status, 404);

  gateway.key = virtualKeyRow({ models: [MODEL] });
  const chat = await import("@/app/api/v1/chat/completions/route");
  const routed = await chat.POST(
    gatewayRequest("/api/v1/chat/completions", { model: HIDDEN, messages: [{ role: "user", content: "hi" }] }),
  );
  assert.equal(routed.status, 200);
  assert.equal(gateway.upstream.find((call) => call.url === `${UPSTREAM}/chat/completions`)?.body?.model, MODEL);
  const logged = recordedDb.called("RequestLog", "create").map((call) => (call.data as { model: string }).model);
  assert.deepEqual(logged, [MODEL]);
});

test("createModelGroup and updateModelGroup persist, preserve, and prune hiddenExtraNames", async () => {
  const { runAsPrincipal } = await import("@/lib/auth/delegation");
  const { createModelGroup, updateModelGroup } = await import("@/lib/models/groups");

  gateway.groups.set(MODEL, {
    ...groupRow(MODEL, { extraNames: [VISIBLE, HIDDEN], hiddenExtraNames: [HIDDEN] }),
    variants: [],
    subscriptionDirect: false,
    mergeSystemMessages: false,
    sessionAffinity: false,
  });

  recordedDb.reset({
    ModelGroup: {
      create: (call: DbCall) => {
        const data = call.data as Record<string, unknown>;
        const row = {
          ...groupRow(String(data.alias)),
          ...data,
          deployments: [],
          priceWindows: [],
        };
        gateway.groups.set(String(data.alias), row);
        return row;
      },
      update: (call: DbCall) => {
        const where = call.where.find((clause): clause is { alias: string } => Boolean(clause && typeof clause === "object" && "alias" in clause));
        const alias = where?.alias ?? MODEL;
        const prev = (gateway.groups.get(alias) ?? {}) as Record<string, unknown>;
        const next = { ...prev, ...(call.data as Record<string, unknown>) };
        gateway.groups.set(alias, next);
        return next;
      },
    },
  });

  const base = { strategy: "least_inflight", numRetries: 0, overflowGroup: "", fallbackGroups: [] };
  await runAsPrincipal(operator(), async () => {
    const created = await createModelGroup({
      ...base,
      alias: "new-model",
      extraNames: ["Alpha-One", "Alpha-Two"],
      hiddenExtraNames: ["ALPHA-TWO", "not-in-extras"],
    });
    assert.deepEqual(created.extraNames, ["alpha-one", "alpha-two"]);
    assert.deepEqual(created.hiddenExtraNames, ["alpha-two"]);

    const preserved = await updateModelGroup({ ...base, alias: MODEL });
    assert.deepEqual(preserved.extraNames, [VISIBLE, HIDDEN]);
    assert.deepEqual(preserved.hiddenExtraNames, [HIDDEN]);

    const pruned = await updateModelGroup({ ...base, alias: MODEL, extraNames: [VISIBLE] });
    assert.deepEqual(pruned.extraNames, [VISIBLE]);
    assert.deepEqual(pruned.hiddenExtraNames, []);

    const toggled = await updateModelGroup({
      ...base,
      alias: "new-model",
      hiddenExtraNames: ["alpha-one", "alpha-two"],
    });
    assert.deepEqual(toggled.hiddenExtraNames, ["alpha-one", "alpha-two"]);
  });

  assert.deepEqual(
    modelGroupCreateSchema.parse({ alias: "x", extraNames: ["a"], hiddenExtraNames: ["a"] }).hiddenExtraNames,
    ["a"],
  );
  assert.deepEqual(modelGroupPatchSchema.parse({ hiddenExtraNames: ["a"] }), { hiddenExtraNames: ["a"] });
  assert.equal(modelGroupPatchSchema.safeParse({ hiddenExtraNames: "a" }).success, false);
});
