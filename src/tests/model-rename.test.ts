import { gateway, gatewayRequest, groupRow, MODEL, resetGateway, UPSTREAM, virtualKeyRow } from "./support/gateway-harness";
import { matchesWhere, type TableRow } from "./support/db-match";
import { recordedDb, type DbCall } from "./support/recorded-db";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { MAX_EXTRA_NAMES } from "@/lib/gateway/catalog/model-names";
import { forgetModelNames } from "@/lib/gateway/routing/name-route";
import { patchModelGroup } from "@/lib/models/group-patch";
import { updateModelGroup } from "@/lib/models/groups";
import { modelGroupCreateSchema, modelGroupPatchSchema } from "@/schemas/app/models";
import { modelAliasCreateSchema, modelAliasUpdateSchema } from "@/schemas/management";
import { BUILDER_MODEL_KEY } from "@/schemas/mcp";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import type { JsonMap } from "@/types/gateway";

const HEADERS = { authorization: "Bearer sk-hub-test" };
const BASE = { strategy: "least_inflight", numRetries: 0, overflowGroup: "", fallbackGroups: [] as string[] };

type Store = {
  deployments: TableRow[];
  priceWindows: TableRow[];
  keys: TableRow[];
  templates: TableRow[];
  catalogEntries: TableRow[];
  priceMarkups: TableRow[];
  accountRouting: TableRow[];
  vectorStores: TableRow[];
  settings: TableRow[];
  audits: TableRow[];
  events: string[];
};

function principal(permissions: Permission[]): AuthenticatedSession {
  return {
    error: false,
    sessionId: "s-1",
    user: { id: "u-ops", username: "ops", orgId: null } as AuthenticatedSession["user"],
    isOwner: false,
    role: null,
    permissions,
    secondFactor: "TOTP",
    ipAddress: null,
    userAgent: null,
  };
}

function hydrateGroup(store: Store, row: TableRow): TableRow {
  const alias = String(row.alias);
  return {
    ...row,
    deployments: store.deployments.filter((dep) => dep.groupAlias === alias),
    priceWindows: store.priceWindows.filter((win) => win.groupAlias === alias),
  };
}

function setupStore(initial: Partial<Store> = {}): Store {
  const store: Store = {
    deployments: [...(initial.deployments ?? [])],
    priceWindows: [...(initial.priceWindows ?? [])],
    keys: [...(initial.keys ?? [])],
    templates: [...(initial.templates ?? [])],
    catalogEntries: [...(initial.catalogEntries ?? [])],
    priceMarkups: [...(initial.priceMarkups ?? [])],
    accountRouting: [...(initial.accountRouting ?? [])],
    vectorStores: [...(initial.vectorStores ?? [])],
    settings: [...(initial.settings ?? [])],
    audits: [...(initial.audits ?? [])],
    events: [],
  };

  function allGroups(): TableRow[] {
    return [...gateway.groups.values()].map((row) => hydrateGroup(store, row as TableRow));
  }

  function updateMatching(rows: TableRow[], call: DbCall): number {
    let count = 0;
    const patch = call.data as Record<string, unknown>;
    for (const row of rows) {
      if (!matchesWhere(row, call.where)) continue;
      Object.assign(row, patch);
      count += 1;
    }
    return count;
  }

  function updateOne(rows: TableRow[], call: DbCall): TableRow | null {
    const patch = call.data as Record<string, unknown>;
    for (const row of rows) {
      if (!matchesWhere(row, call.where)) continue;
      Object.assign(row, patch);
      return row;
    }
    return null;
  }

  recordedDb.reset({
    ModelGroup: {
      first: (call) => allGroups().find((row) => matchesWhere(row, call.where)) ?? null,
      all: (call) => allGroups().filter((row) => matchesWhere(row, call.where)),
      create: (call) => {
        const data = call.data as TableRow;
        const alias = String(data.alias);
        store.events.push(`ModelGroup.create:${alias}`);
        const row: TableRow = {
          ...groupRow(alias, { deployments: [], priceWindows: [] }),
          ...data,
          deployments: [],
          priceWindows: [],
        };
        gateway.groups.set(alias, row);
        return hydrateGroup(store, row);
      },
      update: (call) => {
        const rows = allGroups();
        const hit = rows.find((row) => matchesWhere(row, call.where));
        if (!hit) return null;
        const alias = String(hit.alias);
        store.events.push(`ModelGroup.update:${alias}`);
        const prev = gateway.groups.get(alias) as TableRow;
        const next = { ...prev, ...(call.data as Record<string, unknown>) };
        gateway.groups.set(alias, next);
        return hydrateGroup(store, next);
      },
      updateAndCount: (call) => {
        const patch = call.data as Record<string, unknown>;
        let count = 0;
        for (const [alias, raw] of gateway.groups.entries()) {
          const row = hydrateGroup(store, raw as TableRow);
          if (!matchesWhere(row, call.where)) continue;
          gateway.groups.set(alias, { ...(raw as TableRow), ...patch });
          count += 1;
        }
        return count;
      },
      delete: (call) => {
        const hit = allGroups().find((row) => matchesWhere(row, call.where));
        if (!hit) return null;
        const alias = String(hit.alias);
        store.events.push(`ModelGroup.delete:${alias}`);
        gateway.groups.delete(alias);
        store.deployments = store.deployments.filter((dep) => dep.groupAlias !== alias);
        store.priceWindows = store.priceWindows.filter((win) => win.groupAlias !== alias);
        return hit;
      },
    },
    Deployment: {
      create: (call) => {
        const data = call.data as TableRow;
        const row: TableRow = { id: `dep-${store.deployments.length + 1}`, provider: null, ...data };
        store.deployments.push(row);
        return row;
      },
      update: (call) => updateOne(store.deployments, call),
      updateAndCount: (call) => {
        store.events.push(`Deployment.updateAndCount:${String((call.data as TableRow).groupAlias ?? "")}`);
        return updateMatching(store.deployments, call);
      },
      deleteAndCount: (call) => {
        const before = store.deployments.length;
        store.deployments = store.deployments.filter((row) => !matchesWhere(row, call.where));
        return before - store.deployments.length;
      },
    },
    ModelPriceWindow: {
      createAndCount: (call) => {
        const rows = call.data as TableRow[];
        for (const row of rows) {
          store.priceWindows.push({ id: `win-${store.priceWindows.length + 1}`, ...row });
        }
        return rows.length;
      },
      updateAndCount: (call) => {
        store.events.push(`ModelPriceWindow.updateAndCount:${String((call.data as TableRow).groupAlias ?? "")}`);
        return updateMatching(store.priceWindows, call);
      },
      deleteAndCount: (call) => {
        const before = store.priceWindows.length;
        store.priceWindows = store.priceWindows.filter((row) => !matchesWhere(row, call.where));
        return before - store.priceWindows.length;
      },
    },
    VirtualKey: {
      first: (call) => store.keys.find((row) => matchesWhere(row, call.where)) ?? gateway.key,
      all: (call) => store.keys.filter((row) => matchesWhere(row, call.where)),
      update: (call) => updateOne(store.keys, call),
    },
    ModelTemplate: {
      all: (call) => store.templates.filter((row) => matchesWhere(row, call.where)),
      update: (call) => updateOne(store.templates, call),
    },
    CatalogEntry: {
      updateAndCount: (call) => updateMatching(store.catalogEntries, call),
    },
    PriceMarkup: {
      updateAndCount: (call) => updateMatching(store.priceMarkups, call),
    },
    AccountRouting: {
      updateAndCount: (call) => updateMatching(store.accountRouting, call),
    },
    VectorStore: {
      updateAndCount: (call) => updateMatching(store.vectorStores, call),
    },
    Setting: {
      first: (call) => store.settings.find((row) => matchesWhere(row, call.where)) ?? null,
      all: (call) => store.settings.filter((row) => matchesWhere(row, call.where)),
      update: (call) => updateOne(store.settings, call),
    },
    GatewayAuditLog: {
      create: (call) => {
        const row = call.data as TableRow;
        store.audits.push(row);
        return row;
      },
    },
  });

  return store;
}

function seedGroup(store: Store, alias: string, extra: Record<string, unknown> = {}) {
  const row = groupRow(alias, {
    variants: [],
    extraNames: [],
    hiddenExtraNames: [],
    subscriptionDirect: false,
    mergeSystemMessages: false,
    sessionAffinity: false,
    ...extra,
  });
  const deps = (row.deployments as TableRow[]).map((dep) => ({ ...dep, groupAlias: alias }));
  const wins = ((row.priceWindows ?? []) as TableRow[]).map((win) => ({ ...win, groupAlias: alias }));
  store.deployments.push(...deps);
  store.priceWindows.push(...wins);
  gateway.groups.set(alias, { ...row, deployments: [], priceWindows: [] });
}

beforeEach(() => {
  resetGateway();
  forgetModelNames();
  gateway.groups.clear();
});

afterEach(() => {
  gateway.groups.clear();
  gateway.groups.set(MODEL, groupRow(MODEL));
  forgetModelNames();
});

test("renaming moves deployments and price windows before deleting old row, keeps old name visible and routable", async () => {
  const store = setupStore();
  seedGroup(store, "gpt-old", {
    extraNames: ["legacy-name"],
    hiddenExtraNames: ["legacy-name"],
    priceWindows: [{ id: "win-1", startMinute: 0, endMinute: 360, priceInput: "0.001", priceOutput: "0.002" }],
  });

  const renamed = await runAsPrincipal(principal([PERMISSIONS.MODELS_MANAGE]), () =>
    updateModelGroup({
      ...BASE,
      alias: "gpt-old",
      newAlias: "GPT-New",
    }),
  );

  assert.equal(renamed.alias, "gpt-new");
  assert.deepEqual(renamed.extraNames, ["legacy-name", "gpt-old"]);
  assert.deepEqual(renamed.hiddenExtraNames, ["legacy-name"]);
  assert.equal(renamed.deployments.length, 1);
  assert.equal(renamed.deployments[0]?.groupAlias, "gpt-new");
  assert.equal(renamed.priceWindows.length, 1);
  assert.equal(gateway.groups.has("gpt-old"), false);
  assert.equal(gateway.groups.has("gpt-new"), true);

  const createIdx = store.events.indexOf("ModelGroup.create:gpt-new");
  const depMoveIdx = store.events.indexOf("Deployment.updateAndCount:gpt-new");
  const winMoveIdx = store.events.indexOf("ModelPriceWindow.updateAndCount:gpt-new");
  const deleteIdx = store.events.indexOf("ModelGroup.delete:gpt-old");
  assert.ok(createIdx >= 0 && depMoveIdx > createIdx && winMoveIdx > createIdx && deleteIdx > depMoveIdx && deleteIdx > winMoveIdx);

  assert.equal(store.audits.at(-1)?.action, "model.rename");
  assert.equal(store.audits.at(-1)?.objectId, "gpt-new");

  const modelsRoute = await import("@/app/api/v1/models/route");
  const listed = (await (await modelsRoute.GET(new Request("http://hub.local/api/v1/models", { headers: HEADERS }))).json()) as {
    data: JsonMap[];
  };
  const ids = listed.data.map((entry) => String(entry.id));
  assert.equal(ids.includes("gpt-new"), true);
  assert.equal(ids.includes("gpt-old"), true);
  assert.equal(ids.includes("legacy-name"), false);

  const chat = await import("@/app/api/v1/chat/completions/route");
  const res = await chat.POST(
    gatewayRequest("/api/v1/chat/completions", { model: "gpt-old", messages: [{ role: "user", content: "hi" }] }),
  );
  assert.equal(res.status, 200);
  assert.equal(gateway.upstream.find((call) => call.url === `${UPSTREAM}/chat/completions`)?.body?.model, "gpt-old");
});

test("renaming with keepOldName false does not add the old alias to extraNames", async () => {
  const store = setupStore();
  seedGroup(store, "gpt-old", { extraNames: ["keep-me"] });

  const renamed = await runAsPrincipal(principal([PERMISSIONS.MODELS_MANAGE]), () =>
    updateModelGroup({
      ...BASE,
      alias: "gpt-old",
      newAlias: "gpt-new",
      keepOldName: false,
    }),
  );

  assert.equal(renamed.alias, "gpt-new");
  assert.deepEqual(renamed.extraNames, ["keep-me"]);
  assert.equal(gateway.groups.has("gpt-old"), false);

  const modelsRoute = await import("@/app/api/v1/models/route");
  const listed = (await (await modelsRoute.GET(new Request("http://hub.local/api/v1/models", { headers: HEADERS }))).json()) as {
    data: JsonMap[];
  };
  const ids = listed.data.map((entry) => String(entry.id));
  assert.equal(ids.includes("gpt-new"), true);
  assert.equal(ids.includes("gpt-old"), false);
});

test("promoting an existing extra name to primary alias removes it from extraNames and hiddenExtraNames", async () => {
  const store = setupStore();
  const extras = ["promoted-name", ...Array.from({ length: MAX_EXTRA_NAMES - 1 }, (_, i) => `extra-${i}`)];
  seedGroup(store, "old-primary", {
    extraNames: extras,
    hiddenExtraNames: ["promoted-name", "extra-0"],
  });

  const renamed = await runAsPrincipal(principal([PERMISSIONS.MODELS_MANAGE]), () =>
    updateModelGroup({
      ...BASE,
      alias: "old-primary",
      newAlias: "promoted-name",
    }),
  );

  assert.equal(renamed.alias, "promoted-name");
  assert.equal(renamed.extraNames.length, MAX_EXTRA_NAMES);
  assert.equal(renamed.extraNames.includes("promoted-name"), false);
  assert.equal(renamed.extraNames.includes("old-primary"), true);
  assert.deepEqual(renamed.hiddenExtraNames, ["extra-0"]);
});

test("renaming rewrites all internal references atomically", async () => {
  const store = setupStore({
    keys: [
      virtualKeyRow({ id: "k1", models: ["gpt-old", "other-model"] }),
      virtualKeyRow({ id: "k2", models: ["gpt-old", "gpt-new"] }),
      virtualKeyRow({ id: "k3", models: ["other-model"] }),
    ],
    templates: [
      { id: "t1", models: ["gpt-old", "other-model"] },
      { id: "t2", models: ["gpt-old", "gpt-new"] },
    ],
    catalogEntries: [
      { providerId: "p1", upstreamId: "u1", alias: "gpt-old" },
      { providerId: "p1", upstreamId: "u2", alias: "other-model" },
    ],
    priceMarkups: [
      { id: "m1", model: "gpt-old", percent: "10" },
      { id: "m2", model: "other-model", percent: "5" },
    ],
    accountRouting: [
      { kind: "claude", strategy: "smart", kickoffModel: "gpt-old" },
      { kind: "codex", strategy: "smart", kickoffModel: "other-model" },
    ],
    vectorStores: [
      { id: "vs1", embeddingModel: "gpt-old", rerankModel: "gpt-old", ocrModel: "gpt-old" },
      { id: "vs2", embeddingModel: "other-model", rerankModel: "", ocrModel: "" },
    ],
    settings: [
      { key: BUILDER_MODEL_KEY, value: "gpt-old" },
      {
        key: "enterprise",
        value: JSON.stringify({
          catalog_jev: { enabled: true, model: "gpt-old", api_key: "enc:sealed-secret" },
          cache_semantic: { enabled: true, model: "gpt-old", threshold: 0.9 },
          vector_stores: {
            embedding_model: "gpt-old",
            embedding_dimensions: 1536,
            ocr_model: "gpt-old",
            rerank_model: "gpt-old",
          },
          pii_detector: { model: "gpt-old", timeout_seconds: 10 },
          untouched_secret: "enc:keep-me",
        }),
      },
    ],
  });
  seedGroup(store, "gpt-old", { overflowGroup: "other-model", fallbackGroups: ["other-model"] });
  seedGroup(store, "other-model", { overflowGroup: "gpt-old", fallbackGroups: ["gpt-old", "third-model"] });
  seedGroup(store, "third-model", { overflowGroup: "", fallbackGroups: ["gpt-old", "gpt-new"] });

  await runAsPrincipal(principal([PERMISSIONS.MODELS_MANAGE]), () =>
    patchModelGroup("gpt-old", { newAlias: "gpt-new" }),
  );

  const other = gateway.groups.get("other-model") as TableRow;
  assert.equal(other.overflowGroup, "gpt-new");
  assert.deepEqual(other.fallbackGroups, ["gpt-new", "third-model"]);

  const third = gateway.groups.get("third-model") as TableRow;
  assert.deepEqual(third.fallbackGroups, ["gpt-new"]);

  assert.deepEqual(store.keys[0]?.models, ["gpt-new", "other-model"]);
  assert.deepEqual(store.keys[1]?.models, ["gpt-new"]);
  assert.deepEqual(store.keys[2]?.models, ["other-model"]);

  assert.deepEqual(store.templates[0]?.models, ["gpt-new", "other-model"]);
  assert.deepEqual(store.templates[1]?.models, ["gpt-new"]);

  assert.equal(store.catalogEntries[0]?.alias, "gpt-new");
  assert.equal(store.catalogEntries[1]?.alias, "other-model");

  assert.equal(store.priceMarkups[0]?.model, "gpt-new");
  assert.equal(store.priceMarkups[1]?.model, "other-model");

  assert.equal(store.accountRouting[0]?.kickoffModel, "gpt-new");
  assert.equal(store.accountRouting[1]?.kickoffModel, "other-model");

  assert.equal(store.vectorStores[0]?.embeddingModel, "gpt-new");
  assert.equal(store.vectorStores[0]?.rerankModel, "gpt-new");
  assert.equal(store.vectorStores[0]?.ocrModel, "gpt-new");
  assert.equal(store.vectorStores[1]?.embeddingModel, "other-model");

  assert.equal(store.settings[0]?.value, "gpt-new");
  const enterprise = JSON.parse(String(store.settings[1]?.value)) as Record<string, unknown>;
  assert.deepEqual(enterprise.catalog_jev, { enabled: true, model: "gpt-new", api_key: "enc:sealed-secret" });
  assert.deepEqual(enterprise.cache_semantic, { enabled: true, model: "gpt-new", threshold: 0.9 });
  assert.deepEqual(enterprise.vector_stores, {
    embedding_model: "gpt-new",
    embedding_dimensions: 1536,
    ocr_model: "gpt-new",
    rerank_model: "gpt-new",
  });
  assert.deepEqual(enterprise.pii_detector, { model: "gpt-new", timeout_seconds: 10 });
  assert.equal(enterprise.untouched_secret, "enc:keep-me");
});

test("renaming replaces price windows and updates deployments on the new alias", async () => {
  const store = setupStore();
  seedGroup(store, "gpt-old", {
    priceWindows: [{ id: "win-1", startMinute: 0, endMinute: 60, priceInput: "0.001", priceOutput: "0.002" }],
  });

  const renamed = await runAsPrincipal(principal([PERMISSIONS.MODELS_MANAGE]), () =>
    updateModelGroup({
      ...BASE,
      alias: "gpt-old",
      newAlias: "gpt-new",
      priceWindows: [{ start: "22:00", end: "06:00", priceInput: 0.005, priceOutput: 0.01 }],
      deployments: [
        {
          id: "gpt-old-route",
          kind: "openai_compat",
          baseUrl: UPSTREAM,
          model: "gpt-new-upstream",
          weight: 2,
          costInput: 0.001,
          costOutput: 0.002,
          providerId: null,
        },
        {
          kind: "openai_compat",
          baseUrl: "https://backup.test/v1",
          model: "gpt-backup",
          weight: 1,
          costInput: 0.002,
          costOutput: 0.004,
          providerId: null,
        },
      ],
    }),
  );

  assert.equal(renamed.alias, "gpt-new");
  assert.deepEqual(renamed.priceWindows, [{ start: "22:00", end: "06:00", priceInput: 0.005, priceOutput: 0.01 }]);
  assert.equal(renamed.deployments.length, 2);
  assert.equal(renamed.deployments[0]?.groupAlias, "gpt-new");
  assert.equal(renamed.deployments[0]?.model, "gpt-new-upstream");
  assert.equal(renamed.deployments[1]?.groupAlias, "gpt-new");
  assert.equal(renamed.deployments[1]?.model, "gpt-backup");
});

test("renaming rejects invalid, reserved, colliding, variant-taken, and over-limit targets", async () => {
  const store = setupStore();
  seedGroup(store, "gpt-old", { variants: ["fast"] });
  seedGroup(store, "taken-alias", { extraNames: ["taken-extra"], variants: ["fast"] });
  seedGroup(store, "target-fast");
  seedGroup(store, "full-extras", {
    extraNames: Array.from({ length: MAX_EXTRA_NAMES }, (_, i) => `extra-${i}`),
  });

  await runAsPrincipal(principal([PERMISSIONS.MODELS_MANAGE]), async () => {
    await assert.rejects(updateModelGroup({ ...BASE, alias: "gpt-old", newAlias: "   " }), /ALIAS_REQUIRED/);
    await assert.rejects(updateModelGroup({ ...BASE, alias: "gpt-old", newAlias: "auto" }), /ALIAS_RESERVED/);
    await assert.rejects(updateModelGroup({ ...BASE, alias: "gpt-old", newAlias: "api/gpt-new" }), /ALIAS_RESERVED/);
    await assert.rejects(updateModelGroup({ ...BASE, alias: "gpt-old", newAlias: "anthropic/gpt-new" }), /ALIAS_RESERVED/);
    await assert.rejects(updateModelGroup({ ...BASE, alias: "gpt-old", newAlias: "taken-alias" }), /ALIAS_EXISTS/);
    await assert.rejects(updateModelGroup({ ...BASE, alias: "gpt-old", newAlias: "taken-extra" }), /ALIAS_EXISTS/);
    await assert.rejects(updateModelGroup({ ...BASE, alias: "gpt-old", newAlias: "taken-alias-fast" }), /ALIAS_EXISTS/);
    await assert.rejects(updateModelGroup({ ...BASE, alias: "gpt-old", newAlias: "target" }), /VARIANT_TAKEN/);
    await assert.rejects(updateModelGroup({ ...BASE, alias: "full-extras", newAlias: "full-renamed" }), /EXTRA_NAME_INVALID/);

    const okWithoutOld = await updateModelGroup({
      ...BASE,
      alias: "full-extras",
      newAlias: "full-renamed",
      keepOldName: false,
    });
    assert.equal(okWithoutOld.alias, "full-renamed");
    assert.equal(okWithoutOld.extraNames.length, MAX_EXTRA_NAMES);
  });
});

test("renaming requires models:manage permission", async () => {
  const store = setupStore();
  seedGroup(store, "gpt-old");

  await runAsPrincipal(principal([PERMISSIONS.MODELS_READ]), async () => {
    await assert.rejects(updateModelGroup({ ...BASE, alias: "gpt-old", newAlias: "gpt-new" }), /FORBIDDEN/);
    await assert.rejects(patchModelGroup("gpt-old", { newAlias: "gpt-new" }), /FORBIDDEN/);
  });
  assert.equal(gateway.groups.has("gpt-old"), true);
  assert.equal(gateway.groups.has("gpt-new"), false);
});

test("management and app API schemas accept rename fields on patch and reject them on create", () => {
  assert.deepEqual(modelAliasUpdateSchema.parse({ new_alias: "gpt-new", keep_old_name: false }), {
    new_alias: "gpt-new",
    keep_old_name: false,
  });
  assert.equal(modelAliasUpdateSchema.safeParse({ new_alias: "   " }).success, false);
  assert.equal(modelAliasUpdateSchema.safeParse({ new_alias: "a".repeat(121) }).success, false);
  assert.equal(modelAliasUpdateSchema.safeParse({ keep_old_name: "yes" }).success, false);
  assert.equal(modelAliasCreateSchema.safeParse({ alias: "gpt-1", new_alias: "gpt-2" }).success, false);

  assert.deepEqual(modelGroupPatchSchema.parse({ newAlias: "gpt-new", keepOldName: true }), {
    newAlias: "gpt-new",
    keepOldName: true,
  });
  assert.equal(modelGroupPatchSchema.safeParse({ newAlias: "" }).success, false);
  assert.equal(modelGroupPatchSchema.safeParse({ newAlias: "a".repeat(121) }).success, false);
  assert.equal(modelGroupPatchSchema.safeParse({ keepOldName: "no" }).success, false);
  assert.equal(modelGroupCreateSchema.safeParse({ alias: "gpt-1", newAlias: "gpt-2" }).success, false);
});
