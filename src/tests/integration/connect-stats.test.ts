import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { test, afterAll, afterEach, beforeEach, jest } from "bun:test";
import { GET as statsGet } from "@/app/api/app/v1/connect/stats/route";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { PERMISSIONS as P } from "@/lib/auth/permissions";
import { loadConnectStats } from "@/lib/connect/stats";
import { CONNECT_STATS_TOP_MODELS } from "@/lib/connect/stats-shape";
import { digest, randomToken, seal } from "@/lib/crypto";
import db from "@/lib/db/prisma";
import { rollups } from "@/lib/db/rollups";
import { patchEnterprise } from "@/lib/settings/enterprise";
import { appCall as call, signedInWithRole } from "./support/app-api";
import { closeDatabase, uniqueName } from "./support/database";
import { preserveSetting, sessionOf, TestData } from "./support/fixtures";
import type { ConnectStatsSide } from "@/types/connect";

const NOW = new Date("2031-03-03T12:00:00.000Z");
const TODAY = "2031-03-03";
const DAY_MS = 86_400_000;
const NO_RESPONSE_CACHE = {
  responseCacheHits: 0,
  responseCacheSemanticHits: 0,
  responseCacheMisses: 0,
  responseCacheSavedTokens: 0,
  responseCacheSavedCost: 0,
  responseCacheLookupCost: 0,
};

let data: TestData;
let restoreEnterprise: () => Promise<void>;
let roleIds: string[];
let keyIds: string[];
let providerIds: string[];
let linkIds: string[];
let logIds: string[];

beforeEach(async () => {
  data = new TestData();
  [roleIds, keyIds, providerIds, linkIds, logIds] = [[], [], [], [], []];
  restoreEnterprise = await preserveSetting("enterprise");
  await patchEnterprise({ usage_retention_days: 0, log_retention_days: 0 });
});

afterEach(async () => {
  jest.useRealTimers();
  await db.orm.public.UsageDaily.where((row) => row.keyId.in(keyIds)).deleteAndCount();
  await db.orm.public.RequestLog.where((row) => row.providerId.in(providerIds)).deleteAndCount();
  await db.orm.public.RequestLog.where((row) => row.id.in(logIds)).deleteAndCount();
  await db.orm.public.ProviderConnection.where((row) => row.id.in(providerIds)).deleteAndCount();
  await db.orm.public.ConnectLink.where((row) => row.id.in(linkIds)).deleteAndCount();
  await db.orm.public.VirtualKey.where((row) => row.id.in(keyIds)).deleteAndCount();
  await data.cleanup();
  await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  await restoreEnterprise();
});

afterAll(closeDatabase);

function dayBefore(days: number): string {
  return new Date(Date.parse(TODAY) - days * DAY_MS).toISOString().slice(0, 10);
}

async function meteringKey() {
  const key = await db.orm.public.VirtualKey.create({
    hash: digest(randomToken()),
    prefix: "lhc-it",
    keyAlias: uniqueName("connect-key"),
    logContent: false,
  });
  keyIds.push(key.id);
  return key;
}

async function share() {
  const key = await meteringKey();
  const row = await db.orm.public.ConnectShare.create({
    label: uniqueName("share-label"),
    tokenHash: digest(randomBytes(32).toString("base64url")),
    peerName: uniqueName("peer-name"),
    createdById: uniqueName("share-creator"),
    keyId: key.id,
  });
  return { ...row, key };
}

async function provider() {
  const row = await db.orm.public.ProviderConnection.create({ name: uniqueName("provider-name"), kind: "claude", baseUrl: "", apiKey: "" });
  providerIds.push(row.id);
  return row;
}

async function link(accounts = 1) {
  const row = await db.orm.public.ConnectLink.create({
    label: uniqueName("link-label"),
    baseUrl: `https://${uniqueName("hub-host")}.example.test`,
    token: seal(uniqueName("link-secret")),
    hostName: uniqueName("host-name"),
  });
  linkIds.push(row.id);
  const mirrored = [];
  for (let index = 0; index < accounts; index += 1) {
    const { id: providerId } = await provider();
    const account = `${uniqueName("account")}@example.test`;
    await db.orm.public.ConnectAccount.create({ providerId, linkId: row.id, remoteId: uniqueName("remote"), account });
    mirrored.push({ providerId, account });
  }
  return { ...row, accounts: mirrored };
}

async function used(keyId: string, day: string, model: string, fields: Partial<Parameters<typeof rollups.addUsageDaily>[2]> = {}) {
  const slice = { day, keyId, teamId: "", orgId: "", projectId: "", memberId: "", userId: "", model };
  await rollups.addUsageDaily(db, slice, {
    requests: 1,
    errors: 0,
    rateLimited: 0,
    latencyMs: 0,
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: 0,
    purchaseCost: 0,
    cacheSavings: 0,
    ...NO_RESPONSE_CACHE,
    ...fields,
  });
}

type LogInput = Partial<Parameters<typeof db.orm.public.RequestLog.create>[0]>;

function logged(providerId: string, createdAt: string, model: string, fields: LogInput = {}) {
  return db.orm.public.RequestLog.create({ providerId, createdAt: new Date(createdAt), model, status: 200, ...fields });
}

async function stats(days: 7 | 30 | 90) {
  const viewer = sessionOf(await data.user(), { permissions: [P.PROVIDERS_READ] });
  jest.useFakeTimers({ toFake: ["Date"], now: NOW });
  try {
    return await runAsPrincipal(viewer, () => loadConnectStats({ days }));
  } finally {
    jest.useRealTimers();
  }
}

function own(side: ConnectStatsSide, ids: string[]) {
  return side.connections.filter((entry) => ids.includes(entry.id));
}

function onDay(side: ConnectStatsSide, day: string) {
  return side.daily.find((entry) => entry.day === day);
}

test("shares are summed from the metering keys of existing shares only", async () => {
  const [busy, quiet, idle] = [await share(), await share(), await share()];
  const foreign = await meteringKey();
  const [first, second] = [uniqueName("model"), uniqueName("model")];
  await used(busy.keyId, TODAY, first, {
    requests: 4,
    errors: 2,
    rateLimited: 1,
    latencyMs: 1_000,
    promptTokens: 100,
    completionTokens: 20,
    cacheReadTokens: 60,
    cost: "0.5",
  });
  await used(busy.keyId, dayBefore(6), second, { requests: 1, latencyMs: 500, promptTokens: 7, completionTokens: 3, cost: "0.25" });
  await used(quiet.keyId, TODAY, first, { requests: 1, latencyMs: 0, promptTokens: 1, completionTokens: 1, cost: "0.125" });
  await used(busy.keyId, dayBefore(7), first, { requests: 50 });
  await used(foreign.id, TODAY, first, { requests: 900 });

  const { range, shares } = await stats(7);
  assert.equal(range, 7);
  assert.deepEqual([shares.from, shares.to, shares.days, shares.daily.length], ["2031-02-25", TODAY, 7, 7]);
  assert.deepEqual(shares.totals, {
    requests: 6,
    errors: 2,
    rateLimited: 1,
    promptTokens: 108,
    completionTokens: 24,
    cacheReadTokens: 60,
    cost: 0.875,
    avgLatencyMs: 250,
  });
  assert.deepEqual(onDay(shares, TODAY), { day: TODAY, requests: 5, tokens: 122, cost: 0.625 });
  assert.deepEqual(shares.daily[0], { day: dayBefore(6), requests: 1, tokens: 10, cost: 0.25 });
  assert.deepEqual(own(shares, [busy.id, quiet.id, idle.id]), [
    { id: busy.id, requests: 5, tokens: 130, cost: 0.75 },
    { id: quiet.id, requests: 1, tokens: 2, cost: 0.125 },
    { id: idle.id, requests: 0, tokens: 0, cost: 0 },
  ]);
  assert.deepEqual(shares.models, [
    { id: first, requests: 5, tokens: 122, cost: 0.625 },
    { id: second, requests: 1, tokens: 10, cost: 0.25 },
  ]);
  assert.equal(shares.otherModels, null);
  assert.equal((await stats(30)).shares.totals.requests, 56);
});

test("links are summed from the request logs of mirrored accounts without failure counts", async () => {
  const [busy, idle] = [await link(2), await link()];
  const unmirrored = await provider();
  const model = uniqueName("model");
  const [one, two] = busy.accounts.map((account) => account.providerId) as [string, string];
  const at = `${TODAY}T08:00:00.000Z`;
  await logged(one, at, model, { promptTokens: 10, completionTokens: 5, cacheReadTokens: 4, cost: "0.5", latencyMs: 300 });
  await logged(two, at, model, { promptTokens: 1, completionTokens: 2, cost: "0.25", latencyMs: 100 });
  await logged(two, at, model, { status: 499, latencyMs: 50 });
  await logged(unmirrored.id, at, model);
  const unattributed = await logged("", at, model, { status: 429 });
  logIds.push(unattributed.id);

  const { links } = await stats(7);
  assert.deepEqual(links.totals, {
    requests: 3,
    errors: null,
    rateLimited: null,
    promptTokens: 11,
    completionTokens: 7,
    cacheReadTokens: 4,
    cost: 0.75,
    avgLatencyMs: 150,
  });
  assert.deepEqual(own(links, [busy.id, idle.id]), [
    { id: busy.id, requests: 3, tokens: 18, cost: 0.75 },
    { id: idle.id, requests: 0, tokens: 0, cost: 0 },
  ]);
  assert.deepEqual(links.models, [{ id: model, requests: 3, tokens: 18, cost: 0.75 }]);
  assert.deepEqual(onDay(links, TODAY), { day: TODAY, requests: 3, tokens: 18, cost: 0.75 });
});

test("request logs fall on their UTC day and the period starts at midnight UTC", async () => {
  const { accounts } = await link();
  const { providerId } = accounts[0]!;
  const model = uniqueName("model");
  for (const createdAt of [
    `${dayBefore(7)}T23:59:59.999Z`,
    `${dayBefore(6)}T00:00:00.000Z`,
    `${dayBefore(1)}T23:59:59.999Z`,
    `${TODAY}T00:00:00.000Z`,
    `${TODAY}T23:59:59.999Z`,
    `${dayBefore(-1)}T00:00:00.000Z`,
  ]) {
    await logged(providerId, createdAt, model);
  }
  const { links } = await stats(7);
  assert.deepEqual(
    links.daily.map((entry) => [entry.day, entry.requests]),
    [
      ["2031-02-25", 1],
      ["2031-02-26", 0],
      ["2031-02-27", 0],
      ["2031-02-28", 0],
      ["2031-03-01", 0],
      ["2031-03-02", 1],
      ["2031-03-03", 2],
    ],
  );
  assert.equal(links.totals.requests, 4);
  assert.equal(links.models[0]?.requests, 4);
});

test("each side covers no more days than its own retention keeps", async () => {
  const { keyId } = await share();
  const { accounts } = await link();
  const model = uniqueName("model");
  for (const days of [0, 9, 10, 20]) {
    await used(keyId, dayBefore(days), model);
    await logged(accounts[0]!.providerId, `${dayBefore(days)}T12:00:00.000Z`, model);
  }
  const covered = async (days: 7 | 30 | 90) => {
    const { shares, links } = await stats(days);
    return [shares, links].map((side) => [side.days, side.from, side.daily.length, side.totals.requests]);
  };
  assert.deepEqual(await covered(90), [
    [90, dayBefore(89), 90, 4],
    [90, dayBefore(89), 90, 4],
  ]);
  await patchEnterprise({ usage_retention_days: 20, log_retention_days: 10 });
  assert.deepEqual(await covered(30), [
    [20, dayBefore(19), 20, 3],
    [10, dayBefore(9), 10, 2],
  ]);
  assert.deepEqual(await covered(7), [
    [7, dayBefore(6), 7, 1],
    [7, dayBefore(6), 7, 1],
  ]);
});

test("the busiest models are listed and the others summed on both sides", async () => {
  const { keyId } = await share();
  const { accounts } = await link();
  const prefix = uniqueName("model");
  const names = Array.from({ length: CONNECT_STATS_TOP_MODELS + 2 }, (_, index) => `${prefix}-${index}`);
  const requests = (index: number) => names.length - index;
  for (const [index, model] of names.entries()) {
    await used(keyId, TODAY, model, { requests: requests(index), promptTokens: 10 });
    await db.orm.public.RequestLog.createAndCount(
      Array.from({ length: requests(index) }, () => ({
        providerId: accounts[0]!.providerId,
        createdAt: new Date(`${TODAY}T10:00:00.000Z`),
        model,
        status: 200,
        completionTokens: 1,
      })),
    );
  }
  const { shares, links } = await stats(7);
  for (const side of [shares, links]) {
    assert.deepEqual(
      side.models.map((entry) => [entry.id, entry.requests]),
      names.slice(0, CONNECT_STATS_TOP_MODELS).map((name, index) => [name, requests(index)]),
    );
  }
  assert.deepEqual(shares.otherModels, { count: 2, requests: 3, tokens: 20, cost: 0 });
  assert.deepEqual(links.otherModels, { count: 2, requests: 3, tokens: 3, cost: 0 });
});

test("the figures name nobody: no label, address, key, provider, or user reaches the answer", async () => {
  const [shared, joined] = [await share(), await link()];
  const person = await data.user();
  const account = joined.accounts[0]!;
  const model = uniqueName("model");
  const caller = {
    keyId: uniqueName("caller-key"),
    userId: person.id,
    sessionId: uniqueName("caller-session"),
    agent: uniqueName("caller-agent"),
    tag: uniqueName("caller-tag"),
    error: uniqueName("caller-error"),
    requestedModel: uniqueName("caller-model"),
  };
  await used(shared.keyId, TODAY, model);
  await logged(account.providerId, `${TODAY}T10:00:00.000Z`, model, { ...caller, status: 500 });

  const answer = await stats(7);
  assert.deepEqual([answer.shares.totals.requests, answer.links.totals.requests], [1, 1]);
  const payload = JSON.stringify(answer);
  for (const id of [shared.id, joined.id, model]) assert.equal(payload.includes(id), true, id);
  const personal = [
    shared.label,
    shared.peerName,
    shared.createdById,
    shared.keyId,
    shared.key.keyAlias,
    shared.key.hash,
    joined.label,
    joined.hostName,
    joined.baseUrl,
    account.account,
    account.providerId,
    person.username,
    person.email,
    ...Object.values(caller),
  ];
  for (const value of personal) {
    assert.ok(value);
    assert.equal(payload.includes(value), false, value);
  }
  assert.equal(payload.includes("@"), false);
});

test("the figures need providers:read in the platform view", async () => {
  const user = await data.user();
  const org = await data.org();
  const load = (session: ReturnType<typeof sessionOf>) => runAsPrincipal(session, () => loadConnectStats());
  await assert.rejects(load(sessionOf(user, { permissions: [P.KEYS_READ, P.SPEND_READ_ALL] })), { message: "FORBIDDEN" });
  await assert.rejects(load({ ...sessionOf(user, { permissions: [P.PROVIDERS_READ, P.TENANCY_READ] }), workspaceOrgId: org.id }), {
    message: "PLATFORM_ONLY",
  });
  const member = await data.user({ orgId: org.id });
  await assert.rejects(load({ ...sessionOf(member), permissions: [P.PROVIDERS_READ] }), { message: "PLATFORM_ONLY" });
  await assert.rejects(
    runAsPrincipal(sessionOf(user, { owner: true }), () => loadConnectStats({ days: 14 as never })),
    { message: "VALIDATION" },
  );
  assert.equal((await load(sessionOf(user, { permissions: [P.PROVIDERS_READ] }))).range, 30);
});

test("the app API answers the same figures to a holder of providers:read and refuses other ranges", async () => {
  const { id } = await share();
  const viewer = await signedInWithRole(data, [P.PROVIDERS_READ], roleIds);
  const answer = await call(statsGet, { token: viewer.token, search: "?days=7" });
  assert.equal(answer.status, 200);
  assert.deepEqual([answer.data!.range, (answer.data!.shares as ConnectStatsSide).days], [7, 7]);
  assert.equal(own(answer.data!.shares as ConnectStatsSide, [id]).length, 1);
  assert.equal((await call(statsGet, { token: viewer.token })).data!.range, 30);
  for (const search of ["?days=14", "?days=", "?days=all", "?share=x"]) {
    const refused = await call(statsGet, { token: viewer.token, search });
    assert.deepEqual([refused.status, refused.code], [400, "INVALID_PARAMETER"], search);
  }
  const other = await signedInWithRole(data, [P.KEYS_READ], roleIds);
  const forbidden = await call(statsGet, { token: other.token });
  assert.deepEqual([forbidden.status, forbidden.code], [403, "FORBIDDEN"]);
});

test("the console route answers without a server action and maps refusals to problem codes", async () => {
  const { GET } = await import("@/app/internal-api/connect/stats/route");
  const user = await data.user();
  const read = (permissions: (typeof P)[keyof typeof P][], search = "") =>
    runAsPrincipal(sessionOf(user, { permissions }), () => GET(new NextRequest(`http://localhost:3000/internal-api/connect/stats${search}`)));
  const answer = await read([P.PROVIDERS_READ], "?days=7");
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("cache-control"), "no-store");
  assert.equal(((await answer.json()) as { range: number }).range, 7);
  const refused = await read([P.KEYS_READ]);
  assert.deepEqual([refused.status, ((await refused.json()) as { code: string }).code], [403, "FORBIDDEN"]);
  const invalid = await read([P.PROVIDERS_READ], "?days=14");
  assert.deepEqual([invalid.status, ((await invalid.json()) as { code: string }).code], [400, "INVALID_PARAMETER"]);
});
