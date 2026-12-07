import { gateway, gatewayRequest, resetGateway, UPSTREAM, virtualKeyRow } from "./support/gateway-harness";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { GateError } from "@/lib/gateway/errors";
import { allowModel, modelChain } from "@/lib/gateway/access/gate";
import { withDeployment } from "@/lib/gateway/dispatch/chat";
import { forwardToModel } from "@/lib/gateway/dispatch/upstream";
import { forgetModelNames } from "@/lib/gateway/routing/name-route";
import { outsidePool } from "@/lib/gateway/routing/route-pool";
import { POST as apiChat } from "@/app/api/v1/chat/completions/route";
import { POST as subscriptionChat } from "@/app/api/subscription/v1/chat/completions/route";
import { POST as subscriptionMessages } from "@/app/api/subscription/v1/messages/route";
import type { Principal } from "@/types/gateway";

type FakeRoute = { id: string; kind: string; internal?: boolean };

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
      costInput: 0,
      costOutput: 0,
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
        discovered: [],
      },
    })),
    ...extra,
  };
}

function seedGroups() {
  resetGateway();
  forgetModelNames();
  gateway.groups.clear();
  for (const row of [
    groupRow("qwen4-35b-a3b", [{ id: "ollama-qwen", kind: "openai_compat" }], {
      extraNames: ["qwen-local"],
      subscriptionDirect: false,
    }),
    groupRow("plan-only", [{ id: "plan-seat", kind: "codex" }], {
      extraNames: ["plan-extra"],
    }),
    groupRow("gpt-5.5", [{ id: "openai-gpt", kind: "openai" }], {
      extraNames: ["gpt-alias"],
      variants: ["fast"],
    }),
    groupRow("internal-only", [{ id: "private-dep", kind: "openai_compat", internal: true }], {
      extraNames: ["internal-extra"],
    }),
  ]) {
    gateway.groups.set(row.alias, row);
  }
}

async function errorBody(res: Response): Promise<{ status: number; message: string; code?: string }> {
  const json = (await res.json()) as { error?: { message?: string; code?: string } };
  return { status: res.status, message: json.error?.message ?? "", code: json.error?.code };
}

function chatBody(model: string, extra: Record<string, unknown> = {}) {
  return { model, messages: [{ role: "user", content: "hi" }], ...extra };
}

function restrictedPrincipal(models: string[], opts: { pool?: "api" | "subscription"; requestedModel?: string } = {}): Principal {
  return {
    actor: "k1",
    teamId: "",
    orgId: "",
    userId: "u1",
    memberId: "",
    models,
    routeLimits: {},
    pool: opts.pool ?? "api",
    trace: {
      endpoint: "/api/v1/chat/completions",
      ...(opts.requestedModel ? { requestedModel: opts.requestedModel } : {}),
      piiMode: "",
      piiInput: new Set(),
      piiOutput: new Set(),
      guardInput: new Set(),
      guardOutput: new Set(),
      guardBlocked: false,
    },
  };
}

afterEach(() => {
  resetGateway();
  forgetModelNames();
});

test("outsidePool keeps backward-compatible defaults and formats concrete hints safely", () => {
  assert.equal(outsidePool("subscription").message, "model has no subscription route");
  assert.equal(outsidePool("api").message, "model is only served by subscriptions; call it through /api/subscription/v1");
  assert.equal(outsidePool("api", "subscription").message, "model has no API route");
  assert.equal(outsidePool("internal").message, "model is only served by subscriptions");

  assert.equal(
    outsidePool("subscription", "subscription", {
      requested: "qwen-local",
      alias: "qwen4-35b-a3b",
      hasApiRoute: true,
    }).message,
    "model qwen-local -> qwen4-35b-a3b has no subscription route; use api/qwen-local",
  );
  assert.equal(
    outsidePool("subscription", "subscription", {
      requested: "anthropic/api/qwen-local\r\n",
      alias: "qwen4-35b-a3b",
      hasApiRoute: true,
    }).message,
    "model qwen-local -> qwen4-35b-a3b has no subscription route; use api/qwen-local",
  );
  assert.equal(
    outsidePool("subscription", "subscription", {
      requested: "qwen4-35b-a3b",
      alias: "qwen4-35b-a3b",
      hasApiRoute: true,
    }).message,
    "model qwen4-35b-a3b has no subscription route; use api/qwen4-35b-a3b",
  );
  assert.equal(
    outsidePool("subscription", "subscription", {
      requested: "qwen-local",
      alias: "qwen4-35b-a3b",
      hasApiRoute: false,
    }).message,
    "model qwen-local -> qwen4-35b-a3b has no subscription route",
  );
  assert.equal(
    outsidePool("api", "subscription", {
      requested: "api/plan-only",
      alias: "plan-only",
      hasSubscriptionRoute: true,
    }).message,
    "model plan-only has no API route; call plan-only without api/ on /api/subscription/v1",
  );
  assert.equal(
    outsidePool("api", "subscription", {
      requested: "api/plan-extra",
      alias: "plan-only",
      hasSubscriptionRoute: true,
    }).message,
    "model plan-extra -> plan-only has no API route; call plan-extra without api/ on /api/subscription/v1",
  );
  assert.equal(
    outsidePool("api", "subscription", {
      requested: "api/plan-only",
      alias: "plan-only",
      hasSubscriptionRoute: false,
    }).message,
    "model plan-only has no API route",
  );
});

test("pool mismatch errors on HTTP routes include concrete resolution and routing hints", async () => {
  seedGroups();

  const extraOnSub = await errorBody(
    await subscriptionChat(gatewayRequest("/api/subscription/v1/chat/completions", chatBody("qwen-local"))),
  );
  assert.deepEqual(extraOnSub, {
    status: 404,
    code: "model_not_found",
    message: "model qwen-local -> qwen4-35b-a3b has no subscription route; use api/qwen-local",
  });

  const canonicalOnSub = await errorBody(
    await subscriptionChat(gatewayRequest("/api/subscription/v1/chat/completions", chatBody("qwen4-35b-a3b"))),
  );
  assert.deepEqual(canonicalOnSub, {
    status: 404,
    code: "model_not_found",
    message: "model qwen4-35b-a3b has no subscription route; use api/qwen4-35b-a3b",
  });

  const anthropicOnSub = await errorBody(
    await subscriptionMessages(
      gatewayRequest(
        "/api/subscription/v1/messages",
        { model: "anthropic/qwen-local", max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
        { "anthropic-version": "2023-06-01" },
      ),
    ),
  );
  assert.equal(anthropicOnSub.status, 404);
  assert.equal(anthropicOnSub.message, "model qwen-local -> qwen4-35b-a3b has no subscription route; use api/qwen-local");

  const apiPrefixPlanOnly = await errorBody(
    await subscriptionChat(gatewayRequest("/api/subscription/v1/chat/completions", chatBody("api/plan-only"))),
  );
  assert.deepEqual(apiPrefixPlanOnly, {
    status: 404,
    code: "model_not_found",
    message: "model plan-only has no API route; call plan-only without api/ on /api/subscription/v1",
  });

  const apiPrefixPlanExtra = await errorBody(
    await subscriptionChat(gatewayRequest("/api/subscription/v1/chat/completions", chatBody("api/plan-extra"))),
  );
  assert.deepEqual(apiPrefixPlanExtra, {
    status: 404,
    code: "model_not_found",
    message: "model plan-extra -> plan-only has no API route; call plan-extra without api/ on /api/subscription/v1",
  });

  const planOnApi = await errorBody(
    await apiChat(gatewayRequest("/api/v1/chat/completions", chatBody("plan-only"))),
  );
  assert.deepEqual(planOnApi, {
    status: 404,
    code: "model_not_found",
    message: "model plan-only is only served by subscriptions; call it through /api/subscription/v1",
  });

  const planExtraOnApi = await errorBody(
    await apiChat(gatewayRequest("/api/v1/chat/completions", chatBody("plan-extra"))),
  );
  assert.deepEqual(planExtraOnApi, {
    status: 404,
    code: "model_not_found",
    message: "model plan-extra -> plan-only is only served by subscriptions; call it through /api/subscription/v1",
  });

  assert.deepEqual(gateway.upstream, []);
});

test("model access denials include canonical alias and extra-name or variant resolution", async () => {
  seedGroups();
  gateway.key = virtualKeyRow({ models: ["plan-only"] });

  const extraDenied = await errorBody(
    await apiChat(gatewayRequest("/api/v1/chat/completions", chatBody("qwen-local"))),
  );
  assert.deepEqual(extraDenied, {
    status: 403,
    code: "model_access_denied",
    message: "model qwen-local -> qwen4-35b-a3b is not allowed for this key",
  });

  const canonicalDenied = await errorBody(
    await apiChat(gatewayRequest("/api/v1/chat/completions", chatBody("qwen4-35b-a3b"))),
  );
  assert.deepEqual(canonicalDenied, {
    status: 403,
    code: "model_access_denied",
    message: "model qwen4-35b-a3b is not allowed for this key",
  });

  const apiPrefixExtraDenied = await errorBody(
    await subscriptionChat(gatewayRequest("/api/subscription/v1/chat/completions", chatBody("api/qwen-local"))),
  );
  assert.deepEqual(apiPrefixExtraDenied, {
    status: 403,
    code: "model_access_denied",
    message: "model qwen-local -> qwen4-35b-a3b is not allowed for this key",
  });

  const apiPrefixSameDenied = await errorBody(
    await subscriptionChat(gatewayRequest("/api/subscription/v1/chat/completions", chatBody("api/qwen4-35b-a3b"))),
  );
  assert.deepEqual(apiPrefixSameDenied, {
    status: 403,
    code: "model_access_denied",
    message: "model qwen4-35b-a3b is not allowed for this key",
  });

  const variantDenied = await errorBody(
    await apiChat(gatewayRequest("/api/v1/chat/completions", chatBody("gpt-5.5-fast"))),
  );
  assert.deepEqual(variantDenied, {
    status: 403,
    code: "model_access_denied",
    message: "model gpt-5.5-fast -> gpt-5.5 is not allowed for this key",
  });

  assert.throws(
    () => allowModel(restrictedPrincipal(["plan-only"]), "qwen4-35b-a3b", "api/qwen-local\r\n"),
    (err: unknown) =>
      err instanceof GateError &&
      err.status === 403 &&
      err.message === "model qwen-local -> qwen4-35b-a3b is not allowed for this key",
  );
});

test("fallback denials and fallback pool mismatches do not blame the primary requestedModel", async () => {
  seedGroups();
  gateway.key = virtualKeyRow({ models: ["gpt-5.5"] });

  const plainFallbackDenied = await errorBody(
    await apiChat(gatewayRequest("/api/v1/chat/completions", chatBody("gpt-alias", { fallbacks: ["plan-only"] }))),
  );
  assert.deepEqual(plainFallbackDenied, {
    status: 403,
    code: "model_access_denied",
    message: "fallback model plan-only is not allowed for this key",
  });

  const extraFallbackDenied = await errorBody(
    await apiChat(gatewayRequest("/api/v1/chat/completions", chatBody("gpt-alias", { fallbacks: ["qwen-local"] }))),
  );
  assert.deepEqual(extraFallbackDenied, {
    status: 403,
    code: "model_access_denied",
    message: "fallback model qwen-local -> qwen4-35b-a3b is not allowed for this key",
  });

  assert.throws(
    () =>
      modelChain(restrictedPrincipal(["gpt-5.5"], { requestedModel: "gpt-alias" }), "gpt-5.5", {
        fallbacks: ["plan-only"],
      }),
    (err: unknown) =>
      err instanceof GateError &&
      err.status === 403 &&
      err.message === "fallback model plan-only is not allowed for this key",
  );

  const failing = async () => {
    throw new GateError(500, "upstream_error", "boom");
  };
  await assert.rejects(
    withDeployment(["plan-only", "qwen4-35b-a3b"], {}, failing, {
      pool: "subscription",
      principal: restrictedPrincipal([], { pool: "subscription", requestedModel: "plan-extra" }),
    }),
    (err: unknown) =>
      err instanceof GateError &&
      err.status === 404 &&
      err.message === "model qwen4-35b-a3b has no subscription route; use api/qwen4-35b-a3b",
  );

  await assert.rejects(
    forwardToModel(
      ["qwen4-35b-a3b"],
      restrictedPrincipal([], { pool: "subscription", requestedModel: "qwen-local" }),
      "/embeddings",
      { input: "hi" },
      { pool: "subscription" },
    ),
    (err: unknown) =>
      err instanceof GateError &&
      err.status === 404 &&
      err.message === "model qwen-local -> qwen4-35b-a3b has no subscription route; use api/qwen-local",
  );
});

test("internal-only models still return standard unknown model 404 without leaking hints", async () => {
  seedGroups();

  for (const [surface, path, model] of [
    [apiChat, "/api/v1/chat/completions", "internal-only"],
    [apiChat, "/api/v1/chat/completions", "internal-extra"],
    [subscriptionChat, "/api/subscription/v1/chat/completions", "internal-only"],
    [subscriptionChat, "/api/subscription/v1/chat/completions", "api/internal-only"],
    [subscriptionChat, "/api/subscription/v1/chat/completions", "internal-extra"],
  ] as const) {
    const res = await errorBody(await surface(gatewayRequest(path, chatBody(model))));
    assert.deepEqual(
      res,
      { status: 404, code: "model_not_found", message: "no deployment for model" },
      `${path} ${model}`,
    );
  }
});
