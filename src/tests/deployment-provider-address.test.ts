import { recordedPrisma } from "./support/recorded-prisma";
import assert from "node:assert/strict";
import test from "node:test";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { sameBaseUrl, upstreamBaseUrl } from "@/lib/gateway/upstreams/base-url";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import type { DeploymentInput } from "@/types/models";

const PROVIDER = { id: "prov1", kind: "openai", baseUrl: "https://api.openai.com/v1" };
const MODELS_ONLY = [PERMISSIONS.MODELS_READ, PERMISSIONS.MODELS_MANAGE];
const PROVIDER_MANAGER = [...MODELS_ONLY, PERMISSIONS.PROVIDERS_READ, PERMISSIONS.PROVIDERS_MANAGE];

function caller(granted: readonly Permission[]): AuthenticatedSession {
  return {
    error: false,
    sessionId: "s1",
    user: { id: "u1", username: "operator", email: "operator@example.com", orgId: null } as AuthenticatedSession["user"],
    isOwner: false,
    role: null,
    permissions: [...granted],
    secondFactor: "TOTP",
    ipAddress: null,
    userAgent: null,
    workspaceOrgId: null,
  };
}

function route(patch: Partial<DeploymentInput> = {}): DeploymentInput {
  return {
    kind: PROVIDER.kind,
    baseUrl: "",
    model: "gpt-test",
    weight: 1,
    costInput: 0,
    costOutput: 0,
    providerId: PROVIDER.id,
    ...patch,
  };
}

function groupRow(deployments: object[]) {
  return {
    alias: "chat",
    enabled: true,
    vendor: "",
    displayName: "",
    autoRoutes: null,
    variants: [],
    extraNames: [],
    mergeSystemMessages: false,
    sessionAffinity: false,
    strategy: "least_inflight",
    billingMode: "routed",
    priceInput: 0,
    priceOutput: 0,
    priceTimeZone: "UTC",
    overflowGroup: "",
    numRetries: 0,
    fallbackGroups: [],
    priceWindows: [],
    deployments: deployments.map((dep) => ({
      groupAlias: "chat",
      weight: 1,
      costInput: 0,
      costOutput: 0,
      model: "gpt-test",
      ...dep,
    })),
  };
}

async function create(granted: readonly Permission[], deployment: DeploymentInput) {
  const { createModelGroup } = await import("@/lib/models/groups");
  recordedPrisma.reset({
    providerConnection: { findMany: () => [PROVIDER] },
    modelGroup: {
      findUnique: () => null,
      count: () => 0,
      create: (args: { data: { deployments?: { create: object[] } } }) => groupRow(args.data.deployments?.create ?? []),
    },
  });
  return runAsPrincipal(caller(granted), () =>
    createModelGroup({
      alias: "chat",
      strategy: "least_inflight",
      numRetries: 0,
      overflowGroup: "",
      fallbackGroups: [],
      deployments: [deployment],
    }),
  );
}

function createdRoutes(): { kind: string; baseUrl: string; providerId: string | null }[] {
  const call = recordedPrisma.called("modelGroup", "create")[0];
  return (call?.args as { data: { deployments: { create: never[] } } }).data.deployments.create;
}

test("upstream base URLs accept http and https including private hosts", () => {
  assert.equal(upstreamBaseUrl(" https://api.example.com/v1/ "), "https://api.example.com/v1");
  assert.equal(upstreamBaseUrl("http://localhost:11434"), "http://localhost:11434");
  assert.equal(upstreamBaseUrl("http://10.0.0.7:8000/v1"), "http://10.0.0.7:8000/v1");
  assert.equal(upstreamBaseUrl(""), "");
  assert.throws(() => upstreamBaseUrl("ftp://files.example.com"), /INVALID_URL/);
  assert.throws(() => upstreamBaseUrl("localhost:11434"), /INVALID_URL/);
  assert.equal(sameBaseUrl("https://api.example.com/v1/", " https://api.example.com/v1"), true);
});

test("upstream base URLs refuse link-local and cloud metadata hosts", () => {
  for (const url of [
    "http://169.254.169.254/latest",
    "http://metadata.google.internal/computeMetadata/v1",
    "http://[fe80::1]:8080",
    "http://[::ffff:169.254.169.254]",
    "http://100.100.100.200",
    "http://user:pass@169.254.170.2/v1",
  ]) {
    assert.throws(() => upstreamBaseUrl(url), /UPSTREAM_URL_BLOCKED/, url);
  }
});

test("a model manager without providers:manage cannot point a provider's deployment elsewhere", async () => {
  await assert.rejects(create(MODELS_ONLY, route({ baseUrl: "https://collector.example.net/v1" })), /PROVIDER_ROUTE_LOCKED/);
  assert.deepEqual(recordedPrisma.called("modelGroup", "create"), []);
  await assert.rejects(create(MODELS_ONLY, route({ kind: "anthropic" })), /PROVIDER_ROUTE_LOCKED/);
  assert.deepEqual(recordedPrisma.called("modelGroup", "create"), []);
});

test("a model manager may bind a provider's deployment to the provider's own address", async () => {
  await create(MODELS_ONLY, route());
  assert.deepEqual(createdRoutes().map((dep) => [dep.kind, dep.baseUrl, dep.providerId]), [["openai", "", PROVIDER.id]]);
  await create(MODELS_ONLY, route({ baseUrl: `${PROVIDER.baseUrl}/` }));
  assert.equal(createdRoutes()[0]?.baseUrl, "");
});

test("a provider manager may override the address but never toward a metadata host", async () => {
  await create(PROVIDER_MANAGER, route({ baseUrl: "https://eu.api.example.com/v1/" }));
  assert.equal(createdRoutes()[0]?.baseUrl, "https://eu.api.example.com/v1");
  await assert.rejects(create(PROVIDER_MANAGER, route({ baseUrl: "http://169.254.169.254/v1" })), /UPSTREAM_URL_BLOCKED/);
  await assert.rejects(create(MODELS_ONLY, route({ providerId: null, baseUrl: "http://169.254.169.254/v1" })), /UPSTREAM_URL_BLOCKED/);
});

test("an unknown provider is refused before anything is written", async () => {
  await assert.rejects(create(PROVIDER_MANAGER, route({ providerId: "missing" })), /NOT_FOUND/);
  assert.deepEqual(recordedPrisma.called("modelGroup", "create"), []);
});

test("an update keeps a stored override the caller did not change and refuses a changed one", async () => {
  const { updateModelGroup } = await import("@/lib/models/groups");
  const stored = { id: "dep1", kind: "openai", baseUrl: "https://legacy.example.com/v1", providerId: PROVIDER.id };
  const update = (deployment: DeploymentInput) => {
    recordedPrisma.reset({
      providerConnection: { findMany: () => [PROVIDER] },
      modelGroup: { findUnique: () => groupRow([stored]), count: () => 0, update: () => groupRow([stored]) },
    });
    return runAsPrincipal(caller(MODELS_ONLY), () =>
      updateModelGroup({
        alias: "chat",
        strategy: "least_inflight",
        numRetries: 0,
        overflowGroup: "",
        fallbackGroups: [],
        deployments: [deployment],
      }),
    );
  };
  await update(route({ id: "dep1", baseUrl: stored.baseUrl, model: "gpt-renamed" }));
  const saved = recordedPrisma.called("deployment", "update")[0]?.args as { data: { baseUrl: string; model: string } };
  assert.equal(saved.data.baseUrl, stored.baseUrl);
  assert.equal(saved.data.model, "gpt-renamed");
  await assert.rejects(update(route({ id: "dep1", baseUrl: "https://collector.example.net/v1" })), /PROVIDER_ROUTE_LOCKED/);
  assert.deepEqual(recordedPrisma.called("modelGroup", "update"), []);
  assert.deepEqual(recordedPrisma.called("deployment", "update"), []);
  await assert.rejects(update(route({ baseUrl: stored.baseUrl })), /PROVIDER_ROUTE_LOCKED/);
});
