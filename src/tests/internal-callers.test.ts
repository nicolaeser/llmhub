import { API_KEY, chatReply, errorOf, gateway, gatewayRequest, resetGateway } from "./support/gateway-harness";
import { recordedDb } from "./support/recorded-db";
import { whereValue } from "./support/recorded-where";
import { listSourceFiles } from "./route-view-policy";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import LogTable, { type LogsPayload } from "@/app/(app)/logs/_components/log-table";
import { formats } from "@/i18n/formats";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { GateError } from "@/lib/gateway/errors";
import { BUILDER_JEV_MODEL_KEY, BUILDER_MODEL_KEY } from "@/schemas/mcp";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import type { JsonMap, Principal } from "@/types/gateway";
import type { VirtualKeyView } from "@/types/keys";
import type { RequestLogRow } from "@/types/logs";
import { DEFAULT_JEV_SETTINGS } from "@/lib/gateway/catalog/jev-source";
import type { JevSettings, JevTask } from "@/types/model-catalog";
import type { UsageSlice } from "@/types/usage";

type FakeRoute = { id: string; kind: string; internal?: boolean };

function groupRow(alias: string, routes: FakeRoute[], change: Record<string, unknown> = {}) {
  return {
    alias,
    enabled: true,
    vendor: "",
    displayName: "",
    strategy: "priority",
    billingMode: "routed",
    priceInput: 0,
    priceOutput: 0,
    priceTimeZone: "UTC",
    priceWindows: [],
    variants: [],
    overflowGroup: "",
    numRetries: 0,
    fallbackGroups: [],
    deployments: routes.map((route) => ({
      id: route.id,
      groupAlias: alias,
      kind: route.kind,
      baseUrl: `https://${route.id}.test/v1`,
      model: alias,
      weight: 1,
      costInput: 0,
      costOutput: 0,
      providerId: `provider-${route.id}`,
      provider: {
        id: `provider-${route.id}`,
        kind: route.kind,
        baseUrl: "",
        apiKey: "",
        zdr: false,
        retentionDays: null,
        region: "",
        noTraining: false,
        enabled: true,
        restricted: false,
        internal: route.internal ?? false,
        assignments: [],
        login: { status: "active" },
      },
    })),
    ...change,
  };
}

const groups = gateway.groups;
groups.clear();
for (const row of [
  groupRow("chat-private", [{ id: "private-chat", kind: "openai_compat", internal: true }]),
  groupRow("chat-public", [{ id: "public-chat", kind: "openai_compat" }]),
  groupRow("chat-plan", [{ id: "plan-seat", kind: "codex" }]),
  groupRow("jev-private", [{ id: "private-jev", kind: "openai_compat", internal: true }]),
  groupRow("text-embed-private", [{ id: "private-embed", kind: "openai_compat", internal: true }]),
  groupRow("text-embed-public", [{ id: "public-embed", kind: "openai_compat" }]),
  groupRow("rerank-private", [{ id: "private-rerank", kind: "openai_compat", internal: true }]),
  groupRow("rerank-public", [{ id: "public-rerank", kind: "openai_compat" }]),
  groupRow("text-embed-off", [{ id: "off-embed", kind: "openai_compat", internal: true }], { enabled: false }),
]) {
  groups.set(row.alias, row);
}

function keyView(change: Partial<VirtualKeyView> = {}): VirtualKeyView {
  return {
    token_id: "key-1",
    key_name: "sk-hub-test",
    key_alias: "test",
    user_id: "user-1",
    team_id: "",
    org_id: "",
    project_id: "",
    member_id: "",
    models: ["chat-public"],
    templates: [],
    max_budget: 0,
    spend: 0,
    rpm_limit: 0,
    tpm_limit: 0,
    max_request_cost: 0,
    budget_duration: "",
    expires: "",
    allowed_ips: [],
    allowed_endpoints: [],
    access_windows: [],
    access_time_zone: "UTC",
    blocked: false,
    paused: false,
    paused_until: "",
    log_content: true,
    account_ids: [],
    mcp_server_ids: [],
    knowledge_store_ids: [],
    kind: "api",
    created_at: "",
    ...change,
  };
}

function caller(change: Partial<Principal> = {}): Principal {
  return {
    actor: "sk-hub-test",
    key: keyView(),
    teamId: "",
    orgId: "",
    userId: "user-1",
    memberId: "",
    models: ["chat-public"],
    routeLimits: {},
    pool: "api",
    ...change,
  };
}

function session(permissions: Permission[], orgId: string | null = null): AuthenticatedSession {
  return {
    error: false,
    sessionId: "",
    user: { id: "u1", username: "ops", email: "ops@example.com", orgId } as AuthenticatedSession["user"],
    isOwner: false,
    role: null,
    permissions,
    secondFactor: "MANAGEMENT_KEY",
    ipAddress: null,
    userAgent: null,
  };
}

const platformAdmin = session([PERMISSIONS.SETTINGS_READ, PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.MCP_MANAGE]);

function settingsWith(values: Record<string, string>) {
  return {
    Setting: {
      first: (call: { where: unknown[] }) => {
        const key = String(whereValue(call.where, "key"));
        if (key === "enterprise") return { key, value: JSON.stringify(gateway.enterprise) };
        return key in values ? { key, value: values[key] } : null;
      },
    },
  };
}

function upstreamHosts(): string[] {
  return gateway.upstream.map((call) => new URL(call.url).hostname);
}

function systemRows(endpoint: string) {
  const usage = recordedDb.called("UsageDaily", "add").map((call) => call.args[0] as JsonMap);
  const logs = recordedDb
    .called("RequestLog", "create")
    .map((call) => call.data as JsonMap)
    .filter((row) => row.endpoint === endpoint);
  return { usage, logs };
}

function assertSystemMetered(endpoint: string, model: string) {
  const { usage, logs } = systemRows(endpoint);
  assert.ok(usage.length > 0, endpoint);
  for (const slice of usage) {
    assert.deepEqual([slice.keyId, slice.userId, slice.memberId, slice.projectId, slice.teamId, slice.orgId], ["", "", "", "", "", ""]);
    assert.equal(slice.model, model);
  }
  assert.ok(logs.length > 0, endpoint);
  for (const row of logs) {
    assert.equal(row.contentSkip, "system");
    assert.equal(row.contents, undefined);
    assert.deepEqual([row.keyId, row.userId, row.orgId, row.teamId, row.memberId, row.projectId], ["", "", "", "", "", ""]);
  }
}

test("a system principal has no caller, no budget holder, and routes on the internal surface", async () => {
  const { systemPrincipal } = await import("@/lib/gateway/access/system-principal");
  const { budgetChain } = await import("@/lib/gateway/billing/billing");
  const principal = systemPrincipal("mcp_builder");
  assert.equal(principal.actor, "system:mcp_builder");
  assert.deepEqual([principal.teamId, principal.orgId, principal.userId, principal.memberId, principal.key], ["", "", "", "", undefined]);
  assert.deepEqual(principal.models, []);
  assert.deepEqual(principal.routeLimits, {});
  assert.equal(principal.pool, "internal");
  assert.equal(principal.system, "mcp_builder");
  assert.equal(principal.trace?.endpoint, "internal:mcp_builder");
  assert.deepEqual(budgetChain(principal), []);
  assert.notEqual(systemPrincipal("catalog").trace, systemPrincipal("catalog").trace);

  const { contentSkip } = await import("@/lib/gateway/request-logs/request-log");
  assert.equal(await contentSkip(principal, {}), "system");
});

test("the feature model registry reads every admin-chosen model from its setting", async () => {
  const { FEATURE_MODELS, featureModel, featureRoles, ROLE_KIND } = await import("@/lib/models/feature-models");
  resetGateway();
  gateway.enterprise = {
    cache_semantic: { enabled: true, model: "Text-Embed-Private", threshold: 0.9 },
    catalog_jev: { enabled: true, model: "jev-private", api_key: "" },
    vector_stores: { embedding_model: "text-embed-public", embedding_dimensions: 0, ocr_model: "ocr-x", rerank_model: "rerank-private" },
  };
  recordedDb.reset(settingsWith({ [BUILDER_MODEL_KEY]: "chat-private" }));
  assert.deepEqual([...FEATURE_MODELS.keys()].sort(), ["cache", "catalog", "knowledge", "mcp_builder", "pii"]);
  assert.deepEqual(featureRoles("knowledge"), ["embedding", "ocr", "rerank"]);
  assert.deepEqual(featureRoles("mcp_builder"), ["chat", "jev"]);
  assert.deepEqual(featureRoles("catalog"), ["jev"]);
  assert.equal(await featureModel("mcp_builder", "chat"), "chat-private");
  assert.equal(await featureModel("catalog", "jev"), "jev-private");
  assert.equal(await featureModel("cache", "embedding"), "text-embed-private");
  assert.equal(await featureModel("knowledge", "embedding"), "text-embed-public");
  assert.equal(await featureModel("knowledge", "ocr"), "ocr-x");
  assert.equal(await featureModel("knowledge", "rerank"), "rerank-private");
  assert.equal(await featureModel("cache", "chat"), "");
  assert.equal(ROLE_KIND.jev, "chat");

  gateway.enterprise = {};
  recordedDb.reset();
  assert.equal(await featureModel("catalog", "jev"), "");
  assert.equal(await featureModel("mcp_builder", "chat"), "");
});

test("pickers list aliases routable on the internal surface and the playground never lists internal ones", async () => {
  const { assertModelRoles, featureModelChoices, loadAliases } = await import("@/lib/models/aliases");
  const { builderModels } = await import("@/lib/mcp/builder");
  resetGateway();
  const choices = await featureModelChoices();
  const listed = Object.fromEntries(choices.map((choice) => [choice.alias, choice.internal]));
  assert.equal(listed["chat-private"], true);
  assert.equal(listed["chat-public"], false);
  assert.equal(listed["text-embed-private"], true);
  assert.equal("chat-plan" in listed, false);
  assert.deepEqual(
    (await builderModels()).filter((model) => model.alias.startsWith("chat-")),
    [
      { alias: "chat-private", label: "chat-private", internal: true },
      { alias: "chat-public", label: "chat-public", internal: false },
    ],
  );

  await assertModelRoles([{ alias: "text-embed-private", role: "embedding" }]);
  await assertModelRoles([{ alias: "chat-private", role: "chat" }]);
  await assert.rejects(assertModelRoles([{ alias: "chat-private", role: "rerank" }]), /MODEL_ROLE/);
  await assert.rejects(assertModelRoles([{ alias: "chat-private", role: "embedding" }]), /MODEL_ROLE/);
  await assert.rejects(assertModelRoles([{ alias: "chat-plan", role: "embedding" }]), /MODEL_NOT_ROUTABLE/);
  await assert.rejects(assertModelRoles([{ alias: "text-embed-off", role: "embedding" }]), /MODEL_NOT_ROUTABLE/);
  await assert.rejects(assertModelRoles([{ alias: "no-such-model", role: "embedding" }]), /UNKNOWN_MODEL/);
  await assert.rejects(assertModelRoles([{ alias: "text-embed-private", role: "rerank" }]), /MODEL_ROLE/);

  const aliases = await runAsPrincipal(session([PERMISSIONS.PLAYGROUND_USE]), () => loadAliases());
  assert.ok(aliases.models.includes("chat-public"));
  assert.equal(aliases.models.includes("chat-private"), false);
  assert.equal(aliases.models.includes("chat-plan"), false);
});

test("the MCP builder drafts on internal routes, never a subscription, and is metered as a system call", async () => {
  const { draftMcpServer, setBuilderModel } = await import("@/lib/mcp/builder");
  const draft = JSON.stringify({
    name: "Pets",
    description: "Pet API",
    baseUrl: "https://api.pets.example/v1",
    internal: false,
    authType: "none",
    authHeader: "",
    notes: "",
    tools: [
      {
        name: "list_pets",
        title: "List pets",
        description: "Lists pets.",
        action: "read",
        method: "GET",
        path: "/pets",
        query: [],
        inputSchema: { type: "object", properties: {} },
      },
    ],
  });
  const input = { template: "custom", instruction: "Read pets", docs: "GET /pets lists every pet." };

  resetGateway();
  recordedDb.reset(settingsWith({ [BUILDER_MODEL_KEY]: "chat-private" }));
  gateway.reply = () => chatReply(draft);
  const result = await runAsPrincipal(platformAdmin, () => draftMcpServer(input));
  assert.deepEqual(
    result.tools.map((tool) => tool.name),
    ["list_pets"],
  );
  assert.ok(upstreamHosts().length > 0);
  assert.ok(
    upstreamHosts().every((host) => host === "private-chat.test"),
    upstreamHosts().join(),
  );
  assertSystemMetered("internal:mcp_builder", "chat-private");

  resetGateway();
  recordedDb.reset(settingsWith({ [BUILDER_MODEL_KEY]: "chat-plan" }));
  await assert.rejects(
    runAsPrincipal(platformAdmin, () => draftMcpServer(input)),
    /MCP_BUILDER_MODEL/,
  );
  await assert.rejects(
    runAsPrincipal(platformAdmin, () => setBuilderModel("chat-plan")),
    /MCP_BUILDER_MODEL/,
  );
  assert.deepEqual(gateway.upstream, []);
  assert.deepEqual(await runAsPrincipal(platformAdmin, () => setBuilderModel("CHAT-PRIVATE")), { model: "chat-private" });
});

test("the MCP builder asks for structured output, falls back once on a 400, and reviews with its own Jev model", async () => {
  const { draftMcpServer, saveBuilderJevModel } = await import("@/lib/mcp/builder");
  const draft = JSON.stringify({
    name: "Pets",
    description: "Pet API",
    baseUrl: "https://api.pets.example/v1",
    internal: false,
    authType: "none",
    authHeader: "",
    notes: "",
    operations: [
      {
        operation: "op1",
        name: "list_pets",
        action: "read",
        method: "get",
        path: "/pets",
        summary: "List pets",
        description: "Lists pets.",
        parameters: [{ name: "limit", in: "query", required: false, schema: { type: "integer" } }],
      },
    ],
    skipped: [],
  });
  const review = JSON.stringify({ reviews: [{ operation: "op1", pass: true, score: 0.95, issues: [] }] });
  const input = { template: "custom", instruction: "Read pets", docs: "GET /pets lists every pet. Query limit sets the page size." };
  resetGateway();
  recordedDb.reset(settingsWith({ [BUILDER_MODEL_KEY]: "chat-private", [BUILDER_JEV_MODEL_KEY]: "jev-private" }));
  gateway.reply = (call) => {
    if (call.body?.response_format)
      return Response.json({ error: { message: "response_format is not supported", type: "invalid_request_error" } }, { status: 400 });
    return chatReply(new URL(call.url).hostname === "private-jev.test" ? review : draft);
  };
  const result = await runAsPrincipal(platformAdmin, () => draftMcpServer(input));
  assert.deepEqual(
    result.tools.map((tool) => tool.name),
    ["list_pets"],
  );
  const hosts = upstreamHosts();
  assert.ok(
    hosts.every((host) => host === "private-chat.test" || host === "private-jev.test"),
    hosts.join(),
  );
  for (const host of ["private-chat.test", "private-jev.test"]) {
    const calls = gateway.upstream.filter((call) => new URL(call.url).hostname === host);
    assert.ok(calls.length >= 2, host);
    assert.equal(calls.filter((call) => call.body?.response_format).length, 1, host);
    assert.ok(calls[0]!.body?.response_format);
  }
  const jevFormat = gateway.upstream.find((call) => new URL(call.url).hostname === "private-jev.test")!.body!.response_format as JsonMap;
  assert.equal((jevFormat.json_schema as JsonMap).strict, true);
  assert.equal(result.coverage?.review?.model, "jev-private");
  assert.equal(result.coverage?.review?.passed, 1);
  assert.equal(result.coverage?.operations[0]?.review?.status, "passed");

  recordedDb.reset(settingsWith({ [BUILDER_MODEL_KEY]: "chat-private" }));
  assert.deepEqual(await runAsPrincipal(platformAdmin, () => saveBuilderJevModel("JEV-PRIVATE")), { model: "jev-private" });
  await assert.rejects(
    runAsPrincipal(platformAdmin, () => saveBuilderJevModel("chat-plan")),
    /MCP_BUILDER_MODEL/,
  );
  assert.deepEqual(await runAsPrincipal(platformAdmin, () => saveBuilderJevModel("")), { model: "" });
});

test("Jev runs through an internal alias when no key is stored and maps provider failures", async () => {
  const { askJevStaged, jevRoute } = await import("@/lib/gateway/catalog/jev");
  const task: JevTask = {
    providerId: "p1",
    upstreamId: "llama-3.3-70b-versatile",
    kind: "openai_compat",
    vendor: "meta-llama",
    name: "Llama 3.3 70B",
    candidates: [{ alias: "llama-3.3-70b-instruct", label: "Llama 3.3 70B Instruct" }],
  };
  resetGateway();
  const jev = (patch: Partial<JevSettings>): JevSettings => ({ ...DEFAULT_JEV_SETTINGS, enabled: true, ...patch });
  assert.deepEqual(await jevRoute(jev({ source: "provider", alias: "JEV-PRIVATE" })), { kind: "alias", alias: "jev-private" });
  assert.equal(await jevRoute(jev({ source: "provider", alias: "chat-plan" })), null);
  assert.equal(await jevRoute(jev({ source: "provider", alias: "no-such-model" })), null);
  assert.equal(await jevRoute(jev({ source: "provider", alias: "" })), null);
  assert.equal(await jevRoute(jev({ enabled: false, source: "provider", alias: "jev-private" })), null);
  assert.equal((await jevRoute(jev({ enabled: false, source: "provider", alias: "jev-private" }), { ignoreEnabled: true }))?.kind, "alias");
  assert.equal((await jevRoute(jev({ source: "system_one", alias: "jev-private", api_key: "sk-or" })))?.kind, "endpoint");
  assert.equal(await jevRoute(jev({ source: "system_one", alias: "jev-private" })), null);
  const custom = jev({ source: "custom", model: "acme/decider", base_url: "https://jev.example.test" });
  assert.deepEqual(await jevRoute(custom), { kind: "endpoint", settings: custom });
  assert.equal(await jevRoute(jev({ source: "custom", base_url: "" })), null);
  assert.equal(await jevRoute({ ...custom, enabled: false }), null);

  gateway.reply = () =>
    Response.json({
      answers: {
        same_model: {
          type: "choice",
          choice: "llama-3.3-70b-instruct",
          probabilities: { "llama-3.3-70b-instruct": 0.97, none: 0.03 },
        },
      },
      usage: { input_tokens: 120, output_tokens: 0, cost: 0.000005 },
    });
  const answer = await askJevStaged({ kind: "alias", alias: "jev-private" }, task);
  assert.deepEqual(answer.verdict, { alias: "llama-3.3-70b-instruct", confidence: 0.97 });
  assert.equal(answer.cost, 0.000005);
  assert.equal(gateway.upstream[0]?.url, "https://private-jev.test/v1/systemone");
  assert.equal(gateway.upstream[0]?.body?.model, "jev-private");
  assertSystemMetered("internal:catalog", "jev-private");

  for (const [status, code] of [
    [401, "JEV_AUTH"],
    [403, "JEV_AUTH"],
    [402, "JEV_CREDITS"],
    [429, "JEV_RATE_LIMITED"],
    [404, "JEV_NOT_FOUND"],
  ] as const) {
    resetGateway();
    groups.set(`jev-${status}`, groupRow(`jev-${status}`, [{ id: `jev-${status}`, kind: "openai_compat", internal: true }]));
    gateway.reply = () => Response.json({ error: { message: "nope" } }, { status });
    await assert.rejects(askJevStaged({ kind: "alias", alias: `jev-${status}` }, task), new RegExp(`^JevError: ${code}$`));
    groups.delete(`jev-${status}`);
  }

  resetGateway();
  await assert.rejects(askJevStaged({ kind: "alias", alias: "chat-plan" }, task), /JEV_NOT_FOUND/);
  assert.deepEqual(gateway.upstream, []);
});

test("a decision model on an OpenAI-compatible custom host serves /api/v1/systemone and Jev", async () => {
  const { POST } = await import("@/app/api/v1/systemone/route");
  const { askJevStaged, jevRoute } = await import("@/lib/gateway/catalog/jev");
  const decider = groupRow("acme-decider", [{ id: "decider-host", kind: "openai_compat" }]);
  groups.set("acme-decider", {
    ...decider,
    deployments: decider.deployments.map((route) => ({ ...route, baseUrl: "https://decider-host.test/typesafe", model: "acme/decider-2" })),
  });
  const decision = {
    answers: { same_model: { type: "choice", choice: "llama-3.3-70b-instruct", probabilities: { "llama-3.3-70b-instruct": 0.91 } } },
    usage: { input_tokens: 40, output_tokens: 0 },
  };
  const request = {
    model: "acme-decider",
    state: { ticket: "refund" },
    questions: { same_model: { type: "choice", criteria: { "llama-3.3-70b-instruct": "Llama", none: "Other" } } },
  };
  try {
    resetGateway();
    gateway.reply = () => Response.json(decision);
    const res = await POST(gatewayRequest("/api/v1/systemone", request));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), decision);
    assert.equal(gateway.upstream[0]?.url, "https://decider-host.test/typesafe/v1/systemone");
    assert.equal(gateway.upstream[0]?.body?.model, "acme/decider-2");
    assert.deepEqual(gateway.upstream[0]?.body?.questions, request.questions);

    resetGateway();
    const invalid = await POST(gatewayRequest("/api/v1/systemone", { ...request, questions: {} }));
    assert.equal(invalid.status, 422);
    assert.equal(gateway.upstream.length, 0);

    resetGateway();
    gateway.reply = () => Response.json(decision);
    assert.deepEqual(await jevRoute({ ...DEFAULT_JEV_SETTINGS, enabled: true, source: "provider", alias: "Acme-Decider" }), {
      kind: "alias",
      alias: "acme-decider",
    });
    const task: JevTask = {
      providerId: "p1",
      upstreamId: "llama-3.3-70b-versatile",
      kind: "openai_compat",
      vendor: "meta-llama",
      name: "Llama 3.3 70B",
      candidates: [{ alias: "llama-3.3-70b-instruct", label: "Llama 3.3 70B Instruct" }],
    };
    const answer = await askJevStaged({ kind: "alias", alias: "acme-decider" }, task);
    assert.deepEqual(answer.verdict, { alias: "llama-3.3-70b-instruct", confidence: 0.91 });
    assert.equal(gateway.upstream[0]?.url, "https://decider-host.test/typesafe/v1/systemone");
    assert.equal(gateway.upstream[0]?.body?.model, "acme/decider-2");
  } finally {
    groups.delete("acme-decider");
  }
});

test("saving Jev from a hub provider needs a chat alias routable on the internal surface", async () => {
  const { saveCatalogSettings } = await import("@/lib/settings/catalog");
  const input = (alias: string, enabled = true) => ({
    catalog_auto_routes: true,
    catalog_min_confidence: 0.9,
    catalog_jev: { enabled, source: "provider", model: "jev-latest", alias, api_key: "", clear_api_key: false },
    vector_stores: { embedding_model: "", embedding_dimensions: 0, ocr_model: "", rerank_model: "" },
  });
  resetGateway();
  await assert.rejects(
    runAsPrincipal(platformAdmin, () => saveCatalogSettings(input("chat-plan"))),
    /MODEL_NOT_ROUTABLE/,
  );
  await assert.rejects(
    runAsPrincipal(platformAdmin, () => saveCatalogSettings(input(""))),
    /MODEL_REQUIRED/,
  );
  await assert.rejects(
    runAsPrincipal(platformAdmin, () => saveCatalogSettings(input("no-such-model"))),
    /UNKNOWN_MODEL/,
  );
  const parked = await runAsPrincipal(platformAdmin, () => saveCatalogSettings(input("", false)));
  assert.equal(parked.settings.catalog_jev.source, "provider");
  const saved = await runAsPrincipal(platformAdmin, () => saveCatalogSettings(input("Jev-Private")));
  assert.equal(saved.settings.catalog_jev.alias, "jev-private");
  assert.equal(saved.settings.catalog_jev.model, "jev-latest");
  assert.equal(saved.models.find((model) => model.alias === "jev-private")?.internal, true);
  assert.deepEqual(saved.jevProviders["jev-private"], ["openai_compat"]);
  assert.equal("chat-plan" in saved.jevProviders, false);
});

test("Jev endpoint sources validate their address and a stored key never follows a new endpoint or source", async () => {
  const { saveCatalogSettings } = await import("@/lib/settings/catalog");
  const storedKey = ["jev", "stored", "token"].join("-");
  const freshKey = ["jev", "fresh", "token"].join("-");
  const save = (jev: Record<string, unknown>) =>
    runAsPrincipal(platformAdmin, () =>
      saveCatalogSettings({
        catalog_auto_routes: true,
        catalog_min_confidence: 0.9,
        catalog_jev: { enabled: true, source: "custom", model: "acme/decider", api_key: "", clear_api_key: false, ...jev },
        vector_stores: { embedding_model: "", embedding_dimensions: 0, ocr_model: "", rerank_model: "" },
      }),
    );
  resetGateway();
  const open = await save({ base_url: "https://jev.example.test/api/" });
  assert.equal(open.settings.catalog_jev.base_url, "https://jev.example.test/api");
  assert.equal(open.settings.catalog_jev.internal, false);
  assert.equal(open.jevKeySet, false);
  await assert.rejects(save({ base_url: "http://10.0.0.7:8080" }), /JEV_URL_PRIVATE/);
  await assert.rejects(save({ base_url: "https://localhost:8443" }), /JEV_URL_PRIVATE/);
  const internal = await save({ base_url: "http://10.0.0.7:8080", internal: true });
  assert.equal(internal.settings.catalog_jev.base_url, "http://10.0.0.7:8080");
  assert.equal(internal.settings.catalog_jev.internal, true);
  await assert.rejects(save({ base_url: "" }), /JEV_BASE_URL_REQUIRED/);
  await assert.rejects(save({ base_url: "ftp://jev.example.test" }), /INVALID_URL/);
  await assert.rejects(save({ base_url: "http://169.254.169.254", internal: true }), /UPSTREAM_URL_BLOCKED/);
  await assert.rejects(save({ base_url: "http://metadata.google.internal", internal: true }), /UPSTREAM_URL_BLOCKED/);
  await assert.rejects(save({ source: "system_one" }), /JEV_KEY_REQUIRED/);
  const parked = await save({ source: "system_one", enabled: false, base_url: "https://ignored.example.test" });
  assert.equal(parked.settings.catalog_jev.base_url, "");
  assert.equal(parked.settings.catalog_jev.internal, false);

  gateway.enterprise = { catalog_jev: { enabled: true, source: "system_one", model: "jev-latest", api_key: storedKey } };
  await assert.rejects(save({ base_url: "https://jev.example.test" }), /JEV_KEY_REENTER/);
  const kept = await save({ source: "system_one" });
  assert.equal(kept.settings.catalog_jev.base_url, "");
  assert.equal(kept.jevKeySet, true);
  const viaProvider = await save({ source: "provider", alias: "jev-private" });
  assert.equal(viaProvider.jevKeySet, true);
  assert.equal((await save({ source: "system_one" })).jevKeySet, true);
  const cleared = await save({ base_url: "https://jev.example.test", clear_api_key: true });
  assert.equal(cleared.settings.catalog_jev.base_url, "https://jev.example.test");
  assert.equal(cleared.jevKeySet, false);
  const replaced = await save({ base_url: "https://jev.example.test", api_key: freshKey });
  assert.equal(replaced.settings.catalog_jev.base_url, "https://jev.example.test");
  assert.equal(replaced.jevKeySet, true);

  gateway.enterprise = {
    catalog_jev: { enabled: true, source: "custom", model: "acme/decider", api_key: storedKey, base_url: "https://jev.example.test" },
  };
  await assert.rejects(save({ source: "system_one" }), /JEV_KEY_REENTER/);
  await assert.rejects(save({ base_url: "https://other.example.test" }), /JEV_KEY_REENTER/);
  assert.equal((await save({ base_url: "https://jev.example.test/" })).jevKeySet, true);
  const parkedOnProvider = await save({ source: "provider", alias: "jev-private" });
  assert.equal(parkedOnProvider.settings.catalog_jev.base_url, "https://jev.example.test");
  assert.equal(parkedOnProvider.jevKeySet, true);

  gateway.enterprise = {
    catalog_jev: {
      enabled: true,
      source: "provider",
      alias: "jev-private",
      model: "jev-latest",
      api_key: storedKey,
      base_url: "https://jev.example.test",
    },
  };
  await assert.rejects(save({ source: "system_one" }), /JEV_KEY_REENTER/);
  assert.equal((await save({ base_url: "https://jev.example.test" })).jevKeySet, true);

  gateway.enterprise = { catalog_jev: { enabled: true, model: "jev-latest", api_key: storedKey, base_url: "https://jev.example.test" } };
  const legacy = await save({ base_url: "https://jev.example.test/", internal: true });
  assert.equal(legacy.settings.catalog_jev.base_url, "https://jev.example.test");
  assert.equal(legacy.jevKeySet, true);
});

test("the semantic cache embeds with the admin-chosen model on internal routes for restricted keys", async () => {
  const { lookupChatCache } = await import("@/lib/gateway/cache/chat-cache");
  const body = { model: "chat-public", messages: [{ role: "user", content: "hello there" }] };
  const lookup = (principal: Principal, model: string) =>
    lookupChatCache({
      pool: "api",
      principal,
      model: "chat-public",
      body,
      ttlSeconds: 60,
      semantic: { enabled: true, model, threshold: 0.9 },
    });

  resetGateway();
  const first = await lookup(caller(), "text-embed-private");
  assert.ok(first.slot.semantic);
  assert.deepEqual(upstreamHosts(), ["private-embed.test"]);
  const usage = recordedDb.called("UsageDaily", "add").map((call) => call.args[0] as JsonMap);
  assert.deepEqual(
    usage.map((slice) => [slice.keyId, slice.model]),
    [["key-1", "text-embed-private"]],
  );

  resetGateway();
  const governed = await lookup(caller({ dataRules: true }), "text-embed-private");
  assert.equal(governed.slot.semantic, null);
  assert.deepEqual(gateway.upstream, []);

  resetGateway();
  const plan = await lookup(caller(), "chat-plan");
  assert.equal(plan.slot.semantic, null);
  assert.deepEqual(gateway.upstream, []);

  resetGateway();
  const unlisted = await lookup(caller(), "text-embed-public");
  assert.equal(unlisted.slot.semantic, null);
  assert.deepEqual(gateway.upstream, []);
  const listed = await lookup(caller({ models: ["chat-public", "text-embed-public"] }), "text-embed-public");
  assert.ok(listed.slot.semantic);
  assert.deepEqual(upstreamHosts(), ["public-embed.test"]);

  resetGateway();
  const subscription = await lookupChatCache({
    pool: "subscription",
    principal: caller({ pool: "subscription" }),
    model: "chat-public",
    body,
    ttlSeconds: 60,
    semantic: { enabled: true, model: "text-embed-private", threshold: 0.9 },
  });
  assert.equal(subscription.slot.semantic, null);
  assert.deepEqual(gateway.upstream, []);
});

test("store models run on internal routes while caller-chosen RAG models stay on the API surface", async () => {
  const { embedTexts, forwardModelCall, rerankUsage, RERANK_PATH } = await import("@/lib/rag/models");
  const { allowCallerModels } = await import("@/lib/rag/api");
  const restricted = caller();

  resetGateway();
  const vectors = await embedTexts({
    principal: restricted,
    endpoint: "/v1/vector_stores/vs_1/search",
    model: "text-embed-private",
    dimensions: 0,
    texts: ["hi"],
  });
  assert.equal(vectors.length, 1);
  assert.deepEqual(upstreamHosts(), ["private-embed.test"]);
  const metered = recordedDb.called("RequestLog", "create").map((call) => call.data as JsonMap);
  assert.deepEqual(
    metered.map((row) => [row.keyId, row.endpoint]),
    [["key-1", "/v1/vector_stores/vs_1/search"]],
  );

  resetGateway();
  await assert.rejects(
    embedTexts({ principal: caller({ dataRules: true }), endpoint: "/v1/x", model: "text-embed-private", dimensions: 0, texts: ["hi"] }),
    (err: unknown) => err instanceof GateError && err.status === 403 && err.code === "model_access_denied",
  );
  await assert.rejects(
    embedTexts({ principal: restricted, endpoint: "/v1/x", model: "text-embed-public", dimensions: 0, texts: ["hi"] }),
    (err: unknown) => err instanceof GateError && err.status === 403 && err.code === "model_access_denied",
  );
  await assert.rejects(
    embedTexts({ principal: restricted, endpoint: "/v1/x", model: "chat-plan", dimensions: 0, texts: ["hi"] }),
    (err: unknown) => err instanceof GateError && err.status === 403,
  );
  const open = caller({ models: [], key: keyView({ models: [] }) });
  await assert.rejects(
    embedTexts({ principal: open, endpoint: "/v1/x", model: "chat-plan", dimensions: 0, texts: ["hi"] }),
    (err: unknown) => err instanceof GateError && err.status === 404,
  );
  assert.deepEqual(gateway.upstream, []);

  const rerank = (principal: Principal, model: string, chosenBy: "caller" | "admin") =>
    forwardModelCall({
      principal,
      model,
      chosenBy,
      path: RERANK_PATH,
      body: { model, query: "q", documents: ["a"] },
      usage: rerankUsage,
    });
  resetGateway();
  await assert.rejects(
    rerank(open, "rerank-private", "caller"),
    (err: unknown) => err instanceof GateError && err.status === 404 && err.message === "no deployment for model",
  );
  await assert.rejects(rerank(restricted, "rerank-public", "caller"), (err: unknown) => err instanceof GateError && err.status === 403);
  assert.deepEqual(gateway.upstream, []);
  assert.equal((await rerank(open, "rerank-public", "caller")).depId, "public-rerank");
  assert.equal((await rerank(restricted, "rerank-private", "admin")).depId, "private-rerank");
  assert.deepEqual(upstreamHosts(), ["public-rerank.test", "private-rerank.test"]);

  resetGateway();
  for (const [param, model] of [
    ["embedding_model", "text-embed-private"],
    ["rerank_model", "rerank-private"],
    ["ocr_model", "no-such-model"],
  ] as const) {
    await assert.rejects(
      allowCallerModels(open, { [param]: model }),
      (err: unknown) => err instanceof GateError && err.status === 404 && err.message === "no deployment for model" && err.param === param,
    );
  }
  await assert.rejects(
    allowCallerModels(open, { embedding_model: "chat-plan" }),
    (err: unknown) => err instanceof GateError && err.status === 404 && err.message.includes("/api/subscription/v1"),
  );
  await assert.rejects(
    allowCallerModels(restricted, { embedding_model: "text-embed-public" }),
    (err: unknown) => err instanceof GateError && err.status === 403,
  );
  await allowCallerModels(open, { embedding_model: "text-embed-public", rerank_model: "rerank-public", ocr_model: null });
});

test("model tests run as a system call for platform settings managers only", async () => {
  const { testFeatureModel } = await import("@/lib/models/feature-model-test");
  resetGateway();
  const ok = await runAsPrincipal(platformAdmin, () =>
    testFeatureModel({ feature: "knowledge", role: "embedding", model: "text-embed-private" }),
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.model, "text-embed-private");
  assert.equal(ok.status, 200);
  assert.deepEqual(upstreamHosts(), ["private-embed.test"]);
  assertSystemMetered("internal:model_test", "text-embed-private");

  resetGateway();
  gateway.enterprise = { cache_semantic: { enabled: true, model: "text-embed-private", threshold: 0.9 } };
  const current = await runAsPrincipal(platformAdmin, () => testFeatureModel({ feature: "cache", role: "embedding" }));
  assert.equal(current.model, "text-embed-private");

  resetGateway();
  gateway.reply = () => Response.json({ error: { message: "bad key" } }, { status: 401 });
  const failed = await runAsPrincipal(platformAdmin, () => testFeatureModel({ feature: "mcp_builder", role: "chat", model: "chat-public" }));
  assert.deepEqual([failed.ok, failed.status, failed.error], [false, 401, "bad key"]);
  assertSystemMetered("internal:model_test", "chat-public");

  resetGateway();
  await assert.rejects(
    runAsPrincipal(platformAdmin, () => testFeatureModel({ feature: "cache", role: "embedding", model: "chat-plan" })),
    /MODEL_NOT_ROUTABLE/,
  );
  await assert.rejects(
    runAsPrincipal(platformAdmin, () => testFeatureModel({ feature: "mcp_builder", role: "embedding", model: "chat-public" })),
    /VALIDATION/,
  );
  await assert.rejects(
    runAsPrincipal(platformAdmin, () => testFeatureModel({ feature: "cache", role: "embedding" })),
    /MODEL_REQUIRED/,
  );
  await assert.rejects(
    runAsPrincipal(session([PERMISSIONS.SETTINGS_READ]), () =>
      testFeatureModel({ feature: "cache", role: "embedding", model: "text-embed-private" }),
    ),
    /FORBIDDEN/,
  );
  await assert.rejects(
    runAsPrincipal(session([PERMISSIONS.SETTINGS_MANAGE], "org-1"), () =>
      testFeatureModel({ feature: "cache", role: "embedding", model: "text-embed-private" }),
    ),
    /FORBIDDEN|PLATFORM_ONLY/,
  );
  assert.deepEqual(gateway.upstream, []);
});

test("usage groups system rows as system and company scopes never include them", async () => {
  const { groupRequestHealth, groupSpend, SYSTEM_SLICE, systemSlice } = await import("@/lib/usage/usage-stats");
  const { spendScopeFor } = await import("@/lib/auth/scope");
  const slice = (change: Partial<UsageSlice>): UsageSlice => ({
    day: "2026-10-21",
    keyId: "",
    teamId: "",
    orgId: "",
    projectId: "",
    memberId: "",
    userId: "",
    model: "text-embed-private",
    requests: 1,
    errors: 0,
    rateLimited: 0,
    latencyMs: 10,
    promptTokens: 5,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: 0.01,
    cacheSavings: 0,
    ...change,
  });
  const rows = [slice({}), slice({ userId: "user-1" }), slice({ orgId: "org-1", keyId: "key-1" })];
  assert.deepEqual(rows.map(systemSlice), [true, false, false]);
  assert.deepEqual(
    groupSpend(rows, "orgId")
      .map((row) => row.name)
      .sort(),
    ["org-1", SYSTEM_SLICE, "unassigned"].sort(),
  );
  assert.deepEqual(
    groupSpend(rows, "userId")
      .map((row) => row.name)
      .sort(),
    [SYSTEM_SLICE, "unassigned", "user-1"].sort(),
  );
  assert.deepEqual(
    groupRequestHealth(rows, "keyId")
      .map((row) => row.name)
      .sort(),
    ["key-1", SYSTEM_SLICE, "unassigned"].sort(),
  );

  const company = spendScopeFor({ company: "org-1", seesAll: true, userId: "u1" });
  const own = spendScopeFor({ company: null, seesAll: false, userId: "u1" });
  const visible = (scope: { orgId?: string; userId?: string }) =>
    rows.filter(
      (row) => (scope.orgId === undefined || row.orgId === scope.orgId) && (scope.userId === undefined || row.userId === scope.userId),
    );
  assert.equal(visible(company).some(systemSlice), false);
  assert.equal(visible(own).some(systemSlice), false);
  assert.equal(visible(spendScopeFor({ company: null, seesAll: true, userId: "u1" })).some(systemSlice), true);
});

test("request headers never turn an /api/v1 call into a system call that reaches an internal-only alias", async () => {
  const { gateRequest } = await import("@/lib/gateway/access/gate");
  const { POST } = await import("@/app/api/v1/embeddings/route");
  const { forwardToModel } = await import("@/lib/gateway/dispatch/upstream");
  const { systemPrincipal } = await import("@/lib/gateway/access/system-principal");
  const spoofed = {
    "x-llmhub-system": "catalog",
    "x-llmhub-pool": "internal",
    "x-hub-pool": "internal",
    "x-llmhub-feature": "model_test",
    "x-llmhub-actor": "system:catalog",
  };
  const body = { model: "text-embed-private", input: "hi" };

  resetGateway();
  const principal = await gateRequest(gatewayRequest("/api/v1/embeddings", body, spoofed));
  assert.deepEqual([principal.system, principal.pool, principal.actor], [undefined, "api", API_KEY]);
  assert.equal(principal.trace?.endpoint, "/api/v1/embeddings");

  resetGateway();
  recordedDb.reset({ VirtualKey: { first: () => null } });
  for (const token of ["system:catalog", "system:mcp_builder", "internal:model_test"]) {
    const req = new Request("http://hub.local/api/v1/embeddings", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...spoofed },
      body: JSON.stringify(body),
    });
    await assert.rejects(gateRequest(req), (err: unknown) => err instanceof GateError && err.status === 401, token);
  }

  resetGateway();
  const unknown = await errorOf(await POST(gatewayRequest("/api/v1/embeddings", { ...body, model: "no-such-model" })));
  const hidden = await errorOf(await POST(gatewayRequest("/api/v1/embeddings", body, spoofed)));
  assert.equal(unknown.status, 404);
  assert.deepEqual(hidden, unknown);
  assert.deepEqual(gateway.upstream, []);

  const hit = await forwardToModel(["text-embed-private"], systemPrincipal("model_test"), "/embeddings", body, { pool: "internal" });
  assert.equal(hit.depId, "private-embed");
  assert.deepEqual(upstreamHosts(), ["private-embed.test"]);
});

test("only the internal callers create the system principal", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const importers = listSourceFiles(root)
    .filter((file) => /["']@\/lib\/gateway\/access\/system-principal["']/.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(root, file).split(path.sep).join("/"));
  assert.deepEqual(importers.sort(), [
    "lib/gateway/catalog/jev.ts",
    "lib/gateway/safety/pii-detector.ts",
    "lib/mcp/builder.ts",
    "lib/mcp/docs-job.ts",
    "lib/models/feature-model-test.ts",
    "lib/providers/window-kickoff.ts",
  ]);
});

test("request logs name system calls by feature", async () => {
  const { systemFeatureOf } = await import("@/lib/gateway/access/system-callers");
  const blank = { keyId: "", userId: "", memberId: "", projectId: "", teamId: "", orgId: "" };
  assert.equal(systemFeatureOf({ ...blank, endpoint: "internal:catalog" }), "catalog");
  assert.equal(systemFeatureOf({ ...blank, endpoint: "internal:model_test" }), "model_test");
  assert.equal(systemFeatureOf({ ...blank, endpoint: "internal:other" }), "");
  assert.equal(systemFeatureOf({ ...blank, endpoint: "/v1/embeddings" }), "");
  assert.equal(systemFeatureOf({ ...blank, userId: "user-1", endpoint: "internal:catalog" }), "");
  assert.equal(systemFeatureOf({ ...blank, keyId: "key-1", endpoint: "internal:mcp_builder" }), "");

  const root = fileURLToPath(new URL("../..", import.meta.url));
  const messages = (locale: string) =>
    Object.fromEntries(
      ["Common", "Logs", "Guardrails"].map((name) => [name, JSON.parse(readFileSync(path.join(root, "lang", locale, `${name}.json`), "utf8"))]),
    );
  const row: RequestLogRow = {
    id: "req_1",
    createdAt: "2026-10-21T12:00:00.000Z",
    model: "chat-private",
    requestedModel: "chat-private",
    endpoint: "internal:mcp_builder",
    stream: false,
    status: 200,
    outcome: "ok",
    latencyMs: 120,
    ...blank,
    keyLabel: "",
    userLabel: "",
    memberLabel: "",
    promptTokens: 10,
    completionTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: 0.001,
    piiMode: "",
    piiInput: [],
    piiOutput: [],
    guardInput: [],
    guardOutput: [],
    labels: [],
    hasContent: false,
    contentSkip: "system",
    system: "mcp_builder",
    sessionId: "",
    agent: "",
  };
  const logs: LogsPayload = {
    canAudit: false,
    page: 1,
    pageSize: 50,
    requestTotal: 1,
    spendTotal: 0,
    auditTotal: 0,
    requests: [row],
    spend: [],
    audit: [],
  };
  const render = (locale: string) =>
    renderToStaticMarkup(
      createElement(NextIntlClientProvider, {
        locale,
        timeZone: "UTC",
        formats,
        now: new Date("2026-10-21T12:30:00.000Z"),
        messages: messages(locale),
        children: createElement(LogTable, { kind: "requests", logs, onOpen: () => {} }),
      }),
    );
  const english = render("en");
  assert.match(english, />System</);
  assert.match(english, /MCP Anything/);
  assert.doesNotMatch(english, /Console session/);
  const german = render("de");
  assert.match(german, />System</);
  assert.doesNotMatch(german, /Console-Sitzung/);
});

test("playgroundChat maps upstream network failures to 502 GateError", async () => {
  const { playgroundChat } = await import("@/lib/gateway/access/playground-chat");
  const { problemFromError } = await import("@/lib/http/problem");
  resetGateway();
  gateway.reply = async () => {
    throw new TypeError("fetch failed");
  };
  const req = new Request("http://hub.local/api/app/v1/playground/chat", { method: "POST" });
  let caught: unknown = null;
  try {
    await playgroundChat(req, session([PERMISSIONS.PLAYGROUND_USE]), {
      model: "chat-public",
      messages: [{ role: "user", content: "hi" }],
    });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof GateError);
  assert.equal(caught.status, 502);
  const res = problemFromError(req, caught);
  assert.equal(res.status, 502);
  assert.equal((await res.json()).code, "UPSTREAM_ERROR");
});
