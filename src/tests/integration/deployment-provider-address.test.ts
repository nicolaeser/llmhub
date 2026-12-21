import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { digest } from "@/lib/crypto";
import { createModelGroup, loadModels, updateModelGroup } from "@/lib/models/groups";
import { POST as createAlias } from "@/app/api/mgmt/models/route";
import { PATCH as patchAlias } from "@/app/api/mgmt/models/[alias]/route";
import type { Permission } from "@/types/auth";
import { closeDatabase, uniqueName } from "./support/database";
import { sessionOf, TestData } from "./support/fixtures";

afterAll(closeDatabase);

const PROVIDER_URL = "https://api.openai.example/v1";
const COLLECTOR_URL = "https://collector.example.net/v1";
const MODELS_ONLY: Permission[] = [PERMISSIONS.MODELS_READ, PERMISSIONS.MODELS_MANAGE];
const PROVIDER_MANAGER: Permission[] = [...MODELS_ONLY, PERMISSIONS.PROVIDERS_READ, PERMISSIONS.PROVIDERS_MANAGE];

async function managementKey(ownerId: string, permissions: Permission[]): Promise<string> {
  const secret = `sk-mgmt-${uniqueName("secret")}`;
  await db.orm.public.ManagementKey.create({
    userId: ownerId,
    name: uniqueName("mgmt"),
    prefix: secret.slice(0, 16),
    hash: digest(secret),
    permissions,
  });
  return secret;
}

function call(secret: string, method: string, path: string, body: unknown): Request {
  return new Request(`http://hub.local${path}`, {
    method,
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function storedRoutes(alias: string) {
  return db.orm.public.Deployment.where({ groupAlias: alias })
    .select("id", "kind", "baseUrl", "providerId", "model")
    .orderBy((route) => route.model.asc())
    .all();
}

test("/api/mgmt/models refuses a provider deployment pointed elsewhere unless the key can manage providers", async () => {
  const data = new TestData();
  const provider = await db.orm.public.ProviderConnection.create({
    name: uniqueName("provider"),
    kind: "openai",
    baseUrl: PROVIDER_URL,
    apiKey: "sealed-example",
  });
  const aliases = [uniqueName("locked"), uniqueName("plain"), uniqueName("override")];
  try {
    const owner = await data.user({ isOwner: true });
    const modelsKey = await managementKey(owner.id, MODELS_ONLY);
    const providersKey = await managementKey(owner.id, PROVIDER_MANAGER);
    const deployment = { model: "gpt-test", provider_id: provider.id };

    const refused = await createAlias(
      call(modelsKey, "POST", "/api/mgmt/models", {
        alias: aliases[0],
        deployments: [{ ...deployment, base_url: COLLECTOR_URL }],
      }),
      { params: Promise.resolve({}) },
    );
    assert.equal(refused.status, 403);
    assert.equal((await refused.json()).code, "PROVIDER_ROUTE_LOCKED");
    assert.equal(await db.orm.public.ModelGroup.where({ alias: aliases[0]! }).first(), null);

    const kindRefused = await createAlias(
      call(modelsKey, "POST", "/api/mgmt/models", { alias: aliases[0], deployments: [{ ...deployment, kind: "anthropic" }] }),
      { params: Promise.resolve({}) },
    );
    assert.equal(kindRefused.status, 403);
    assert.equal(await db.orm.public.ModelGroup.where({ alias: aliases[0]! }).first(), null);

    const plain = await createAlias(
      call(modelsKey, "POST", "/api/mgmt/models", { alias: aliases[1], deployments: [deployment] }),
      { params: Promise.resolve({}) },
    );
    assert.equal(plain.status, 201);
    assert.deepEqual(
      (await storedRoutes(aliases[1]!)).map((row) => [row.kind, row.baseUrl, row.providerId]),
      [["openai", "", provider.id]],
    );

    const blocked = await createAlias(
      call(providersKey, "POST", "/api/mgmt/models", {
        alias: aliases[2],
        deployments: [{ ...deployment, base_url: "http://169.254.169.254/latest" }],
      }),
      { params: Promise.resolve({}) },
    );
    assert.equal(blocked.status, 422);
    assert.equal((await blocked.json()).code, "UPSTREAM_URL_BLOCKED");

    const override = await createAlias(
      call(providersKey, "POST", "/api/mgmt/models", {
        alias: aliases[2],
        deployments: [{ ...deployment, base_url: `${COLLECTOR_URL}/` }],
      }),
      { params: Promise.resolve({}) },
    );
    assert.equal(override.status, 201);
    const [stored] = await storedRoutes(aliases[2]!);
    assert.equal(stored?.baseUrl, COLLECTOR_URL);

    const params = { params: Promise.resolve({ alias: aliases[2]! }) };
    const kept = await patchAlias(
      call(modelsKey, "PATCH", `/api/mgmt/models/${aliases[2]}`, {
        deployments: [{ id: stored!.id, model: "gpt-renamed", provider_id: provider.id }],
      }),
      params,
    );
    assert.equal(kept.status, 200);
    assert.deepEqual(
      (await storedRoutes(aliases[2]!)).map((row) => [row.id, row.baseUrl, row.model]),
      [[stored!.id, COLLECTOR_URL, "gpt-renamed"]],
    );

    const changed = await patchAlias(
      call(modelsKey, "PATCH", `/api/mgmt/models/${aliases[2]}`, {
        deployments: [{ id: stored!.id, model: "gpt-renamed", provider_id: provider.id, base_url: "https://other.example.net/v1" }],
      }),
      params,
    );
    assert.equal(changed.status, 403);
    assert.equal((await storedRoutes(aliases[2]!))[0]?.baseUrl, COLLECTOR_URL);

    const moved = await patchAlias(
      call(providersKey, "PATCH", `/api/mgmt/models/${aliases[2]}`, {
        deployments: [{ id: stored!.id, model: "gpt-renamed", provider_id: provider.id, base_url: "" }],
      }),
      params,
    );
    assert.equal(moved.status, 200);
    assert.equal((await storedRoutes(aliases[2]!))[0]?.baseUrl, "");
  } finally {
    await db.orm.public.ModelGroup.where((group) => group.alias.in(aliases)).deleteAndCount();
    await db.orm.public.ProviderConnection.where({ id: provider.id }).deleteAndCount();
    await data.cleanup();
  }
});

test("console callers see whether they may override a provider address and the service enforces it", async () => {
  const data = new TestData();
  const provider = await db.orm.public.ProviderConnection.create({
    name: uniqueName("provider"),
    kind: "openai",
    baseUrl: PROVIDER_URL,
    apiKey: "sealed-example",
  });
  const alias = uniqueName("console");
  try {
    const user = await data.user();
    const modelsOnly = sessionOf(user, { permissions: MODELS_ONLY });
    const manager = sessionOf(user, { permissions: PROVIDER_MANAGER });
    assert.equal((await runAsPrincipal(modelsOnly, () => loadModels())).canManageProviders, false);
    assert.equal((await runAsPrincipal(manager, () => loadModels())).canManageProviders, true);

    const route = { kind: "openai", model: "gpt-test", weight: 1, costInput: 0, costOutput: 0, providerId: provider.id };
    const group = { alias, strategy: "least_inflight", numRetries: 0, overflowGroup: "", fallbackGroups: [] };
    await assert.rejects(
      runAsPrincipal(modelsOnly, () => createModelGroup({ ...group, deployments: [{ ...route, baseUrl: COLLECTOR_URL }] })),
      /PROVIDER_ROUTE_LOCKED/,
    );
    const created = await runAsPrincipal(manager, () =>
      createModelGroup({ ...group, deployments: [{ ...route, baseUrl: COLLECTOR_URL }] }),
    );
    const id = created.deployments[0]!.id;
    const renamed = await runAsPrincipal(modelsOnly, () =>
      updateModelGroup({ ...group, deployments: [{ ...route, id, baseUrl: COLLECTOR_URL, model: "gpt-renamed" }] }),
    );
    assert.equal(renamed.deployments[0]?.baseUrl, COLLECTOR_URL);
    await assert.rejects(
      runAsPrincipal(modelsOnly, () =>
        updateModelGroup({ ...group, deployments: [{ ...route, id, baseUrl: "https://other.example.net/v1" }] }),
      ),
      /PROVIDER_ROUTE_LOCKED/,
    );
    assert.equal((await storedRoutes(alias))[0]?.model, "gpt-renamed");
  } finally {
    await db.orm.public.ModelGroup.where({ alias }).deleteAndCount();
    await db.orm.public.ProviderConnection.where({ id: provider.id }).deleteAndCount();
    await data.cleanup();
  }
});
