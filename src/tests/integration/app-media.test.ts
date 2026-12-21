import "./support/oidc-env";
import assert from "node:assert/strict";
import { test, afterAll, beforeAll } from "bun:test";
import db from "@/lib/db/prisma";
import { PERMISSIONS as P } from "@/lib/auth/permissions";
import { ensureSystemCatalog } from "@/lib/bootstrap/system-catalog";
import { forgetMediaPrices } from "@/lib/gateway/media/media-prices";
import { GET as catalogGet } from "@/app/api/app/v1/media/catalog/route";
import { DELETE as priceDelete, PUT as pricePut } from "@/app/api/app/v1/media/pricing/[...alias]/route";
import { GET as requestsGet } from "@/app/api/app/v1/media/requests/route";
import { GET as usageGet } from "@/app/api/app/v1/media/usage/route";
import { PUT as workspacePut } from "@/app/api/app/v1/session/workspace/route";
import type { JsonValue } from "@/lib/db/types";
import type { Permission } from "@/types/auth";
import type { MediaCapture } from "@/types/media";
import { appCall as call, appSignIn } from "./support/app-api";
import { closeDatabase, uniqueName } from "./support/database";
import { enrollTotp, givePassword } from "./support/factors";
import { TestData } from "./support/fixtures";

beforeAll(ensureSystemCatalog);
afterAll(closeDatabase);

type Item = Record<string, unknown> & { id: string; pricing: Record<string, unknown> | null };
type Counts = { requests: number; errors: number; cost: number };

const HOUR_MS = 3_600_000;

async function appUser(data: TestData, roleIds: string[], permissions: readonly Permission[], orgId?: string) {
  const role = await db.orm.public.Role.create({ name: uniqueName("role"), permissions: [...permissions] });
  roleIds.push(role.id);
  const user = await data.user(orgId ? { orgId } : {});
  await db.orm.public.User.where({ id: user.id }).update({ roleId: role.id });
  const password = await givePassword(user.id);
  const { secret } = await enrollTotp(user.id);
  return { user, token: await appSignIn(user.email, password, secret) };
}

async function owner(data: TestData) {
  const person = await data.user({ isOwner: true });
  const password = await givePassword(person.id);
  const { secret } = await enrollTotp(person.id);
  return { user: person, token: await appSignIn(person.email, password, secret) };
}

function capture(cost: number, quantity: number): MediaCapture {
  return {
    modality: "audio",
    operation: "audio.speech",
    source: "reference",
    estimated: false,
    currency: "USD",
    lines: [{ unit: "character", quantity, price: 0.000015, cost: quantity * 0.000015 }],
    purchase: quantity * 0.000015,
    listed: quantity * 0.000015,
    markupPercent: 0,
    cost,
  };
}

test("the media catalog and operator prices are platform-only and round-trip to the reference rates", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  const alias = uniqueName("tts");
  try {
    await db.orm.public.ModelGroup.create({
      alias,
      vendor: "openai",
      deployments: (relation) => relation.create([{ kind: "openai", model: "tts-1" }]),
    });
    const org = await data.org();
    const manager = await owner(data);
    const reader = await appUser(data, roleIds, [P.MODELS_READ]);
    const outsider = await appUser(data, roleIds, [P.SPEND_READ]);

    const catalog = await call(catalogGet, { token: reader.token });
    assert.equal(catalog.status, 200);
    assert.equal(catalog.data?.canManage, false);
    assert.equal(catalog.data?.currency, "USD");
    assert.match(String(catalog.data?.revision), /^[0-9a-f]+$/);
    const routes = catalog.data?.routes as { operation: string; path: string; models: string[] }[];
    assert.ok(
      routes.every((route) => route.path.startsWith("/api/v1/")),
      JSON.stringify(routes.map((route) => route.path)),
    );
    assert.ok(routes.find((route) => route.operation === "audio.speech")?.models.includes(alias));
    const listed = (catalog.data!.models as Record<string, unknown>[]).find((model) => model.alias === alias);
    assert.equal(listed?.indexedBy, "registry");
    assert.equal(listed?.modality, "audio");
    const referenceRates = [{ unit: "character", price: 0.000015 }];
    assert.deepEqual((listed!.pricing as Record<string, unknown>).source, "reference");
    assert.deepEqual((listed!.pricing as Record<string, unknown>).referenceRates, referenceRates);

    assert.deepEqual(
      [(await call(catalogGet, { token: outsider.token })).status, (await call(catalogGet, { token: outsider.token })).code],
      [403, "FORBIDDEN"],
    );
    const readOnlyPut = await call(pricePut, {
      method: "PUT",
      token: reader.token,
      params: { alias: [alias] } as unknown as Record<string, string>,
      body: { rates: [{ unit: "character", price: 0.00002 }] },
    });
    assert.deepEqual([readOnlyPut.status, readOnlyPut.code], [403, "FORBIDDEN"]);

    const managed = await call(catalogGet, { token: manager.token });
    assert.equal(managed.data?.canManage, true);
    const params = { alias: alias.split("/") } as unknown as Record<string, string>;
    const rates = [
      { unit: "character", price: 0.00002 },
      { unit: "request", price: 0.001 },
    ];
    const set = await call(pricePut, { method: "PUT", token: manager.token, params, body: { rates } });
    assert.equal(set.status, 200, JSON.stringify(set));
    assert.equal(set.data?.alias, alias);
    assert.equal((set.data!.pricing as Record<string, unknown>).source, "operator");
    assert.deepEqual((set.data!.pricing as Record<string, unknown>).rates, rates);
    assert.deepEqual((set.data!.pricing as Record<string, unknown>).referenceRates, referenceRates);
    const reread = await call(catalogGet, { token: manager.token });
    const stored = (reread.data!.models as Record<string, unknown>[]).find((model) => model.alias === alias);
    assert.equal((stored!.pricing as Record<string, unknown>).source, "operator");
    assert.notEqual(reread.data?.revision, catalog.data?.revision);

    const invalid = await call(pricePut, {
      method: "PUT",
      token: manager.token,
      params,
      body: { rates: [{ unit: "character", price: -1 }] },
    });
    assert.deepEqual([invalid.status, invalid.code], [422, "MEDIA_RATES_INVALID"]);
    const unknownUnit = await call(pricePut, { method: "PUT", token: manager.token, params, body: { rates: [{ unit: "frame", price: 1 }] } });
    assert.deepEqual([unknownUnit.status, unknownUnit.code], [422, "MEDIA_RATES_INVALID"]);
    const empty = await call(pricePut, { method: "PUT", token: manager.token, params, body: { rates: [] } });
    assert.deepEqual([empty.status, empty.code], [422, "MEDIA_RATES_INVALID"]);
    const extra = await call(pricePut, { method: "PUT", token: manager.token, params, body: { rates, note: "x" } });
    assert.deepEqual([extra.status, extra.code], [422, "VALIDATION"]);
    const missing = await call(pricePut, {
      method: "PUT",
      token: manager.token,
      params: { alias: [uniqueName("missing")] } as unknown as Record<string, string>,
      body: { rates },
    });
    assert.deepEqual([missing.status, missing.code], [404, "NOT_FOUND"]);

    const cleared = await call(priceDelete, { method: "DELETE", token: manager.token, params });
    assert.equal(cleared.status, 200);
    assert.equal((cleared.data!.pricing as Record<string, unknown>).source, "reference");
    assert.deepEqual((cleared.data!.pricing as Record<string, unknown>).rates, referenceRates);
    assert.equal(await db.orm.public.MediaPrice.where({ alias }).first(), null);

    const view = await call(workspacePut, { method: "PUT", token: manager.token, body: { orgId: org.id } });
    assert.equal(view.status, 200);
    const companyView = await call(catalogGet, { token: manager.token });
    assert.deepEqual([companyView.status, companyView.code], [403, "PLATFORM_ONLY"]);
    const companyPut = await call(pricePut, { method: "PUT", token: manager.token, params, body: { rates } });
    assert.deepEqual([companyPut.status, companyPut.code], [403, "PLATFORM_ONLY"]);
    assert.equal(await db.orm.public.MediaPrice.where({ alias }).first(), null);
  } finally {
    await db.orm.public.MediaPrice.where({ alias }).deleteAndCount();
    await db.orm.public.ModelGroup.where({ alias }).deleteAndCount();
    forgetMediaPrices();
    await data.cleanup();
    if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});

test("media usage and requests stay inside the caller's spend scope and never return content", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  const logIds: string[] = [];
  const voice = uniqueName("voice");
  const painter = uniqueName("painter");
  try {
    const [mine, theirs] = await Promise.all([data.org(), data.org()]);
    const auditor = await appUser(data, roleIds, [P.SPEND_READ, P.SPEND_READ_ALL], mine.id);
    const member = await appUser(data, roleIds, [P.SPEND_READ], mine.id);
    const stranger = await appUser(data, roleIds, [P.SPEND_READ, P.SPEND_READ_ALL], theirs.id);
    const blind = await appUser(data, roleIds, [P.KEYS_READ], mine.id);
    const key = await data.key({ orgId: mine.id, userId: member.user.id });
    const now = Date.now();
    const rows = [
      {
        orgId: mine.id,
        userId: member.user.id,
        keyId: key.id,
        model: voice,
        endpoint: "/api/v1/audio/speech",
        status: 200,
        cost: 0.5,
        media: capture(0.5, 100),
        at: now - HOUR_MS,
      },
      {
        orgId: mine.id,
        userId: auditor.user.id,
        keyId: "",
        model: voice,
        endpoint: "/api/v1/audio/speech",
        status: 502,
        cost: 0,
        media: null,
        at: now - 2 * HOUR_MS,
      },
      {
        orgId: mine.id,
        userId: auditor.user.id,
        keyId: "",
        model: painter,
        endpoint: "/api/v1/images/generations",
        status: 200,
        cost: 2,
        media: null,
        at: now - 3 * 24 * HOUR_MS,
      },
      {
        orgId: mine.id,
        userId: auditor.user.id,
        keyId: "",
        model: painter,
        endpoint: "/api/v1/videos/vid_123/remix",
        status: 200,
        cost: 1.25,
        media: null,
        at: now - 4 * HOUR_MS,
      },
      {
        orgId: mine.id,
        userId: auditor.user.id,
        keyId: "",
        model: painter,
        endpoint: "/api/v1/chat/completions",
        status: 200,
        cost: 9,
        media: null,
        at: now - HOUR_MS,
      },
      {
        orgId: mine.id,
        userId: auditor.user.id,
        keyId: "",
        model: painter,
        endpoint: "/api/v1/images/generations",
        status: 200,
        cost: 7,
        media: null,
        at: now - 30 * 24 * HOUR_MS,
      },
      {
        orgId: theirs.id,
        userId: stranger.user.id,
        keyId: "",
        model: voice,
        endpoint: "/api/v1/audio/speech",
        status: 200,
        cost: 4,
        media: null,
        at: now - HOUR_MS,
      },
    ];
    for (const row of rows) {
      const created = await db.orm.public.RequestLog.create({
        orgId: row.orgId,
        userId: row.userId,
        keyId: row.keyId,
        model: row.model,
        requestedModel: row.model,
        endpoint: row.endpoint,
        provider: "openai",
        status: row.status,
        outcome: row.status >= 400 ? "error" : "ok",
        latencyMs: 120,
        cost: String(row.cost),
        error: row.status >= 400 ? "upstream said something private" : "",
        createdAt: new Date(row.at),
        ...(row.media ? { media: row.media as unknown as JsonValue } : {}),
        contents: (relation) => relation.create([{ request: { input: "secret prompt" } as JsonValue, response: null }]),
      });
      logIds.push(created.id);
    }

    const refused = await call(usageGet, { token: auditor.token, search: "?days=5" });
    assert.deepEqual([refused.status, refused.code], [400, "INVALID_PARAMETER"]);
    const unknown = await call(requestsGet, { token: auditor.token, search: "?pageSize=25&cursor=1" });
    assert.deepEqual([unknown.status, unknown.code], [400, "INVALID_PARAMETER"]);
    const tooLarge = await call(requestsGet, { token: auditor.token, search: "?pageSize=101" });
    assert.deepEqual([tooLarge.status, tooLarge.code], [400, "INVALID_PARAMETER"]);
    const noPermission = await call(usageGet, { token: blind.token });
    assert.deepEqual([noPermission.status, noPermission.code], [403, "FORBIDDEN"]);

    const week = await call(usageGet, { token: auditor.token });
    assert.equal(week.status, 200);
    assert.equal(week.data?.days, 7);
    assert.equal(week.data?.currency, "USD");
    assert.deepEqual(week.data?.totals, { requests: 4, errors: 1, cost: 3.75 });
    assert.deepEqual(
      (week.data!.byModality as ({ modality: string } & Counts)[]).map((entry) => [entry.modality, entry.requests, entry.errors, entry.cost]),
      [
        ["image", 1, 0, 2],
        ["audio", 2, 1, 0.5],
        ["video", 1, 0, 1.25],
      ],
    );
    assert.deepEqual(
      (week.data!.byOperation as ({ operation: string } & Counts)[]).map((entry) => [entry.operation, entry.requests]),
      [
        ["image.generation", 1],
        ["audio.speech", 2],
        ["video.remix", 1],
      ],
    );
    assert.deepEqual(
      (week.data!.byModel as ({ model: string; modality: string } & Counts)[]).map((entry) => [
        entry.model,
        entry.modality,
        entry.requests,
        entry.cost,
      ]),
      [
        [painter, "image", 2, 3.25],
        [voice, "audio", 2, 0.5],
      ],
    );
    const daily = week.data?.daily as ({ day: string } & Counts)[];
    assert.ok(daily.length === 7 || daily.length === 8);
    assert.equal(daily.at(-1)?.day, new Date(Date.now()).toISOString().slice(0, 10));
    assert.equal(
      daily.reduce((sum, day) => sum + day.requests, 0),
      4,
    );
    assert.ok(daily.every((day, index) => index === 0 || day.day > daily[index - 1]!.day));

    const quarter = await call(usageGet, { token: auditor.token, search: "?days=90" });
    assert.deepEqual(quarter.data?.totals, { requests: 5, errors: 1, cost: 10.75 });
    const today = await call(usageGet, { token: auditor.token, search: "?days=1" });
    assert.deepEqual(today.data?.totals, { requests: 3, errors: 1, cost: 1.75 });

    const own = await call(usageGet, { token: member.token });
    assert.deepEqual(own.data?.totals, { requests: 1, errors: 0, cost: 0.5 });
    const other = await call(usageGet, { token: stranger.token });
    assert.deepEqual(other.data?.totals, { requests: 1, errors: 0, cost: 4 });

    const page = await call(requestsGet, { token: auditor.token, search: "?pageSize=2" });
    assert.equal(page.status, 200);
    const items = page.data?.items as Item[];
    assert.deepEqual([page.data?.page, page.data?.pageSize, page.data?.hasMore], [1, 2, true]);
    assert.deepEqual(
      items.map((item) => [item.model, item.endpoint, item.status]),
      [
        [voice, "/v1/audio/speech", 200],
        [voice, "/v1/audio/speech", 502],
      ],
    );
    const [priced, failed] = items;
    assert.deepEqual(Object.keys(priced!).sort(), [
      "cost",
      "createdAt",
      "endpoint",
      "id",
      "keyId",
      "keyLabel",
      "latencyMs",
      "modality",
      "model",
      "operation",
      "outcome",
      "pricing",
      "provider",
      "requestedModel",
      "status",
      "stream",
      "userLabel",
    ]);
    assert.deepEqual([priced?.modality, priced?.operation, priced?.keyId, priced?.keyLabel], ["audio", "audio.speech", key.id, key.keyAlias]);
    assert.equal(priced?.userLabel, member.user.username);
    assert.deepEqual(priced?.pricing, {
      source: "reference",
      estimated: false,
      currency: "USD",
      purchase: null,
      listed: null,
      markupPercent: null,
      lines: [{ unit: "character", quantity: 100, price: 0.000015, cost: 0.0015 }],
    });
    assert.equal(failed?.pricing, null);
    const serialized = JSON.stringify(page.data);
    assert.equal(serialized.includes("secret prompt"), false);
    assert.equal(serialized.includes("something private"), false);

    const second = await call(requestsGet, { token: auditor.token, search: "?pageSize=2&page=2" });
    assert.deepEqual(
      (second.data!.items as Item[]).map((item) => item.endpoint),
      ["/v1/videos/vid_123/remix", "/v1/images/generations"],
    );
    assert.equal(second.data?.hasMore, true);
    const video = await call(requestsGet, { token: auditor.token, search: "?modality=video" });
    assert.deepEqual(
      (video.data!.items as Item[]).map((item) => [item.operation, item.modality]),
      [["video.remix", "video"]],
    );
    const byModel = await call(requestsGet, { token: auditor.token, search: `?model=${encodeURIComponent(voice)}` });
    assert.equal((byModel.data!.items as Item[]).length, 2);

    const memberRows = await call(requestsGet, { token: member.token });
    assert.deepEqual(
      (memberRows.data!.items as Item[]).map((item) => item.id),
      [logIds[0]],
    );
    const strangerRows = await call(requestsGet, { token: stranger.token });
    assert.deepEqual(
      (strangerRows.data!.items as Item[]).map((item) => item.id),
      [logIds[6]],
    );
  } finally {
    if (logIds.length) await db.orm.public.RequestLog.where((row) => row.id.in(logIds)).deleteAndCount();
    await data.cleanup();
    if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});

test("media request pricing shows purchase, list and markup only to pricing readers in the platform view", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  const logIds: string[] = [];
  const model = uniqueName("transcriber");
  try {
    const org = await data.org();
    const spender = await appUser(data, roleIds, [P.SPEND_READ, P.SPEND_READ_ALL]);
    const pricer = await appUser(data, roleIds, [P.SPEND_READ, P.SPEND_READ_ALL, P.PRICING_READ]);
    const tenant = await appUser(data, roleIds, [P.SPEND_READ, P.SPEND_READ_ALL, P.PRICING_READ], org.id);
    const manager = await owner(data);
    const media: MediaCapture = {
      modality: "audio",
      operation: "audio.transcription",
      source: "operator",
      estimated: false,
      currency: "USD",
      lines: [
        { unit: "input_token", quantity: 1000, price: 0.000006, cost: 0.006, match: { token: "audio" } },
        { unit: "output_token", quantity: 200, price: 0.00001, cost: 0.002, match: { token: "text" } },
      ],
      purchase: 0.006,
      listed: 0.008,
      markupPercent: 25,
      cost: 0.01,
    };
    const created = await db.orm.public.RequestLog.create({
      orgId: org.id,
      userId: tenant.user.id,
      keyId: "",
      model,
      requestedModel: model,
      endpoint: "/api/v1/audio/transcriptions",
      provider: "openai",
      status: 200,
      outcome: "ok",
      latencyMs: 90,
      cost: String(media.cost),
      error: "",
      media: media as unknown as JsonValue,
    });
    logIds.push(created.id);
    const search = `?model=${encodeURIComponent(model)}`;
    const pricingFor = async (token: string) => {
      const page = await call(requestsGet, { token, search });
      assert.equal(page.status, 200, JSON.stringify(page));
      const items = page.data?.items as Item[];
      assert.deepEqual(
        items.map((item) => item.id),
        [created.id],
      );
      return { cost: items[0]!.cost as number, pricing: items[0]!.pricing };
    };
    const hidden = {
      source: "operator",
      estimated: false,
      currency: "USD",
      purchase: null,
      listed: null,
      markupPercent: null,
      lines: [
        { unit: "input_token", quantity: 1000, price: 0.0000075, cost: 0.0075, match: { token: "audio" } },
        { unit: "output_token", quantity: 200, price: 0.0000125, cost: 0.0025, match: { token: "text" } },
      ],
    };
    const visible = {
      source: "operator",
      estimated: false,
      currency: "USD",
      purchase: 0.006,
      listed: 0.008,
      markupPercent: 25,
      lines: media.lines,
    };

    const charged = await pricingFor(spender.token);
    assert.deepEqual(charged.pricing, hidden);
    const lineTotal = (charged.pricing!.lines as { cost: number }[]).reduce((sum, line) => sum + line.cost, 0);
    assert.equal(Math.round(lineTotal * 1e10) / 1e10, charged.cost);
    assert.equal(charged.cost, 0.01);

    assert.deepEqual((await pricingFor(pricer.token)).pricing, visible);
    assert.deepEqual((await pricingFor(tenant.token)).pricing, hidden);
    assert.deepEqual((await pricingFor(manager.token)).pricing, visible);
    const view = await call(workspacePut, { method: "PUT", token: manager.token, body: { orgId: org.id } });
    assert.equal(view.status, 200);
    assert.deepEqual((await pricingFor(manager.token)).pricing, hidden);
  } finally {
    if (logIds.length) await db.orm.public.RequestLog.where((row) => row.id.in(logIds)).deleteAndCount();
    await data.cleanup();
    if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});
