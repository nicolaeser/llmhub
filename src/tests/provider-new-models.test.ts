import { recordedDb, type DbCall } from "./support/recorded-db";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { PERMISSIONS } from "@/lib/auth/permissions";
import type { AuthenticatedSession } from "@/types/auth";
import type { GlobalWithWorkerBoot } from "@/types/jobs";

delete process.env.REDIS_URL;

function manager(): AuthenticatedSession {
  return {
    error: false,
    sessionId: "",
    user: { id: "u1", username: "ops", email: "ops@example.com", orgId: null } as AuthenticatedSession["user"],
    isOwner: false,
    role: null,
    permissions: [PERMISSIONS.PROVIDERS_READ, PERMISSIONS.PROVIDERS_MANAGE],
    secondFactor: "TOTP",
    ipAddress: null,
    userAgent: null,
  };
}

function storedProvider(newModels: string) {
  return {
    id: "p1",
    name: "Local",
    kind: "openai_compat",
    baseUrl: "https://local.example.test/v1",
    apiKey: "",
    discovered: [],
    zdr: false,
    retentionDays: null,
    region: "",
    noTraining: false,
    enabled: true,
    restricted: false,
    internal: false,
    newModels,
  };
}

function catalogTimers() {
  return (globalThis as GlobalWithWorkerBoot).__llmhubCatalogTimers ?? new Map();
}

afterEach(async () => {
  const { stopLocalCatalogTasks } = await import("@/lib/gateway/catalog/catalog-tasks");
  stopLocalCatalogTasks();
});

test("a new provider stores the chosen handling of new models and rejects unknown choices", async () => {
  const { createProvider } = await import("@/lib/providers/connections");
  let created: Record<string, unknown> = {};
  const remember = () =>
    recordedDb.reset({
      ProviderConnection: {
        create: (call: DbCall) => {
          created = { ...storedProvider("auto"), ...(call.data as object), id: "p-new" };
          return created;
        },
        first: () => ({ ...created, login: null, assignments: [], subAdd: null, connect: null }),
      },
    });
  remember();
  const session = manager();
  const body = { name: "Local", kind: "openai_compat", baseUrl: "https://local.example.test/v1", apiKey: "sk-local" };

  const made = await runAsPrincipal(session, () => createProvider({ ...body, newModels: "disabled" }));
  const [create] = recordedDb.called("ProviderConnection", "create");
  assert.equal((create?.data as { newModels: string }).newModels, "disabled");
  assert.equal(made.provider.newModels, "disabled");
  assert.ok(catalogTimers().has(`catalog-provider-${made.provider.id}`));

  remember();
  await runAsPrincipal(session, () => createProvider(body));
  const [fallback] = recordedDb.called("ProviderConnection", "create");
  assert.equal((fallback?.data as { newModels: string }).newModels, "auto");

  remember();
  await assert.rejects(
    runAsPrincipal(session, () => createProvider({ ...body, newModels: "everything" as never })),
    /VALIDATION/,
  );
  assert.equal(recordedDb.called("ProviderConnection", "create").length, 0);
});

test("changing how a provider handles new models rebuilds the catalog without fetching the provider again", async () => {
  const { updateProvider } = await import("@/lib/providers/connections");
  const session = manager();
  let mode = "auto";
  recordedDb.reset({
    ProviderConnection: {
      first: () => ({ ...storedProvider(mode), login: null, assignments: [], subAdd: null, connect: null }),
      update: (call: DbCall) => {
        mode = (call.data as { newModels?: string }).newModels ?? mode;
        return storedProvider(mode);
      },
    },
  });
  const updated = await runAsPrincipal(session, () =>
    updateProvider({ id: "p1", name: "", baseUrl: "", apiKey: "", newModels: "active" }),
  );
  assert.equal(updated.provider.newModels, "active");
  assert.ok(catalogTimers().has("catalog-rebuild"));
  assert.equal(catalogTimers().has("catalog-provider-p1"), false);
  const [audit] = recordedDb.called("GatewayAuditLog", "create");
  const row = audit?.data as { beforeJson: string; afterJson: string };
  assert.equal(JSON.parse(row.beforeJson).newModels, "auto");
  assert.equal(JSON.parse(row.afterJson).newModels, "active");

  const { stopLocalCatalogTasks } = await import("@/lib/gateway/catalog/catalog-tasks");
  stopLocalCatalogTasks();
  await runAsPrincipal(session, () => updateProvider({ id: "p1", name: "", baseUrl: "", apiKey: "" }));
  assert.equal(catalogTimers().size, 0);
});

test("the management API accepts and returns the handling of new models", async () => {
  const { providerCreateSchema, providerUpdateSchema } = await import("@/schemas/management");
  const { serializeProvider } = await import("@/lib/management/serialize");
  const { publicProvider } = await import("@/lib/providers/connections");
  assert.equal(providerCreateSchema.parse({ kind: "openai" }).new_models, "auto");
  assert.equal(providerCreateSchema.parse({ kind: "openai", new_models: "active" }).new_models, "active");
  assert.equal(providerCreateSchema.safeParse({ kind: "openai", new_models: "on" }).success, false);
  assert.deepEqual(providerUpdateSchema.parse({ new_models: "disabled" }), { new_models: "disabled" });
  const view = publicProvider(storedProvider("disabled"));
  assert.equal(serializeProvider(view).new_models, "disabled");
  assert.equal(publicProvider(storedProvider("legacy")).newModels, "auto");
});
