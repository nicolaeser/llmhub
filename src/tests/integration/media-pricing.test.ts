import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { stopLocalCatalogTasks } from "@/lib/gateway/catalog/catalog-tasks";
import { clearMediaPrice, setMediaPrice } from "@/lib/gateway/media/media-prices";
import { createKey } from "@/lib/keys/manage";
import { deleteModelGroup, updateModelGroup } from "@/lib/models/groups";
import { createProvider } from "@/lib/providers/connections";
import { money } from "@/lib/utils/money";
import { POST as generateImages } from "@/app/api/v1/images/generations/route";
import type { JsonMap } from "@/types/gateway";
import { closeDatabase, ownerSession, uniqueName } from "./support/database";
import { TestData } from "./support/fixtures";

afterAll(closeDatabase);

const UPSTREAM = "https://media-pricing-upstream.test/v1";

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  const body = typeof init?.body === "string" ? (JSON.parse(init.body) as JsonMap) : {};
  if (url === `${UPSTREAM}/images/generations`) {
    const count = typeof body.n === "number" ? body.n : 1;
    return Response.json({ created: 1, data: Array.from({ length: count }, () => ({ b64_json: "aW1n" })) });
  }
  return Response.json({ error: { message: "offline" } }, { status: 404 });
}) as typeof fetch;

function generate(secret: string, model: string, n: number): Promise<Response> {
  return generateImages(
    new Request("http://hub.local/api/v1/images/generations", {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ model, prompt: "a lighthouse at dusk", n }),
    }),
  );
}

async function latestLog(model: string) {
  return db.orm.public.RequestLog.where({ model })
    .orderBy((log) => log.createdAt.desc())
    .first();
}

test("a media request is priced, logged, rolled up, and charged; operator prices and renames carry through", async () => {
  const owner = await ownerSession();
  const data = new TestData();
  const alias = uniqueName("img");
  const renamed = uniqueName("img-renamed");
  const models = [alias, renamed];
  const providerIds: string[] = [];
  try {
    const created = await runAsPrincipal(owner, () =>
      createProvider({ name: uniqueName("upstream"), kind: "openai_compat", baseUrl: UPSTREAM, apiKey: "sk-upstream" }),
    );
    stopLocalCatalogTasks();
    providerIds.push(created.provider.id);
    await db.orm.public.ModelGroup.create({
      alias,
      deployments: (relation) => relation.create([{ kind: "openai_compat", providerId: created.provider.id, model: "imagen-4.0-generate-001" }]),
    });
    const org = await data.org();
    const project = await data.project(org.id);
    const key = await runAsPrincipal(owner, () => createKey({ alias: uniqueName("key"), projectId: project.id }));
    const keyId = key.key.token_id;
    const secret = key.key.key;

    const first = await generate(secret, alias, 2);
    assert.equal(first.status, 200);
    assert.equal(((await first.json()) as { data: unknown[] }).data.length, 2);
    const log = await latestLog(alias);
    assert.ok(log);
    assert.equal(money(log.cost), 0.08);
    assert.equal(log.endpoint, "/api/v1/images/generations");
    assert.deepEqual(log.media, {
      modality: "image",
      operation: "image.generation",
      source: "reference",
      estimated: false,
      currency: "USD",
      lines: [{ unit: "image", quantity: 2, price: 0.04, cost: 0.08, match: { size: "1024x1024" } }],
      purchase: 0.08,
      listed: 0.08,
      markupPercent: 0,
      cost: 0.08,
    });
    const spend = await db.orm.public.SpendEvent.where({ keyId, model: alias }).all();
    assert.deepEqual(
      spend.map((row) => money(row.cost)),
      [0.08],
    );
    const daily = await db.orm.public.UsageDaily.where({ keyId, model: alias }).all();
    assert.equal(
      daily.reduce((sum, row) => sum + money(row.cost), 0),
      0.08,
    );
    assert.equal(
      daily.reduce((sum, row) => sum + money(row.purchaseCost), 0),
      0.08,
    );
    const charged = await db.orm.public.VirtualKey.select("spend").where({ id: keyId }).first();
    assert.equal(money(charged?.spend ?? "0"), 0.08);

    const priced = await runAsPrincipal(owner, () => setMediaPrice(alias, [{ unit: "image", price: 0.25 }]));
    assert.equal(priced.pricing.source, "operator");
    await generate(secret, alias, 1);
    const operatorLog = await latestLog(alias);
    assert.equal(money(operatorLog?.cost ?? "0"), 0.25);
    assert.equal((operatorLog!.media as JsonMap).source, "operator");
    assert.equal((operatorLog!.media as JsonMap).purchase, 0.04);

    await runAsPrincipal(owner, () =>
      updateModelGroup({
        alias,
        newAlias: renamed,
        keepOldName: false,
        strategy: "least_inflight",
        numRetries: 0,
        overflowGroup: "",
        fallbackGroups: [],
      }),
    );
    const moved = await db.orm.public.MediaPrice.where((row) => row.alias.in(models)).all();
    assert.deepEqual(
      moved.map((row) => row.alias),
      [renamed],
    );
    await generate(secret, renamed, 1);
    assert.equal(money((await latestLog(renamed))?.cost ?? "0"), 0.25);

    const cleared = await runAsPrincipal(owner, () => clearMediaPrice(renamed));
    assert.equal(cleared.pricing.source, "reference");
    await generate(secret, renamed, 1);
    assert.equal(money((await latestLog(renamed))?.cost ?? "0"), 0.04);

    await runAsPrincipal(owner, () => setMediaPrice(renamed, [{ unit: "image", price: 0.3 }]));
    await runAsPrincipal(owner, () => deleteModelGroup(renamed));
    assert.equal((await db.orm.public.MediaPrice.where((row) => row.alias.in(models)).all()).length, 0);
    const audits = await db.orm.public.GatewayAuditLog.where({ actor: owner.user.id })
      .where((row) => row.objectId.in(models))
      .all();
    assert.deepEqual(
      audits
        .map((row) => row.action)
        .filter((action) => action.startsWith("media_price."))
        .sort(),
      ["media_price.create", "media_price.create", "media_price.delete"],
    );
  } finally {
    stopLocalCatalogTasks();
    await db.orm.public.MediaPrice.where((row) => row.alias.in(models)).deleteAndCount();
    await db.orm.public.UsageDaily.where((row) => row.model.in(models)).deleteAndCount();
    await db.orm.public.RequestLog.where((row) => row.model.in(models)).deleteAndCount();
    await db.orm.public.SpendEvent.where((row) => row.model.in(models)).deleteAndCount();
    await db.orm.public.ModelGroup.where((row) => row.alias.in(models)).deleteAndCount();
    await db.orm.public.ProviderConnection.where((row) => row.id.in(providerIds)).deleteAndCount();
    await data.cleanup();
    await db.orm.public.GatewayAuditLog.where({ actor: owner.user.id }).deleteAndCount();
    await db.orm.public.User.where({ id: owner.user.id }).deleteAndCount();
  }
});
