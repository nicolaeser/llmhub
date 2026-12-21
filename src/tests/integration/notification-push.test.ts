import assert from "node:assert/strict";
import { test, afterAll, beforeAll, beforeEach } from "bun:test";
import db from "@/lib/db/prisma";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { getEnterprise, normalizeMobileApp, patchEnterprise } from "@/lib/settings/enterprise";
import { publishNotifications } from "@/lib/notifications/publish";
import { checkPushReceipts, type PushMessage } from "@/lib/notifications/push";
import { pushRecheckReminders } from "@/lib/notifications/push-reminders";
import { sendDigests } from "@/lib/notifications/digest";
import { PUT as deviceRoute } from "@/app/api/app/v1/devices/current/route";
import { POST as muteRoute } from "@/app/api/app/v1/notifications/mute/route";
import { PUT as preferencesRoute } from "@/app/api/app/v1/notifications/preferences/route";
import { appCall as call, signedInWithRole } from "./support/app-api";
import { closeDatabase, uniqueName } from "./support/database";
import { preserveSetting, TestData } from "./support/fixtures";
import type { NotificationDraft } from "@/types/notifications";

const P = PERMISSIONS;
const roleIds: string[] = [];
const sent: PushMessage[] = [];
const receiptRequests: string[][] = [];
const realFetch = globalThis.fetch;
let restoreEnterprise: () => Promise<void>;

beforeAll(async () => {
  restoreEnterprise = await preserveSetting("enterprise");
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = JSON.parse(String(init?.body ?? "null"));
    if (url.endsWith("/push/send")) {
      const messages = body as PushMessage[];
      sent.push(...messages);
      const data = messages.map((message, index) =>
        message.to.includes("gone")
          ? { status: "error", message: "not registered", details: { error: "DeviceNotRegistered" } }
          : { status: "ok", id: `ticket-${Date.now()}-${index}-${Math.random()}` },
      );
      return Response.json({ data });
    }
    if (url.endsWith("/push/getReceipts")) {
      const ids = (body as { ids: string[] }).ids;
      receiptRequests.push(ids);
      return Response.json({
        data: Object.fromEntries(ids.map((id) => [id, { status: "error", details: { error: "DeviceNotRegistered" } }])),
      });
    }
    throw new Error(`no outbound call expected: ${url}`);
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await restoreEnterprise();
  if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  await closeDatabase();
});

beforeEach(async () => {
  sent.length = 0;
  await patchEnterprise({
    mobile_app: normalizeMobileApp({ ...(await getEnterprise()).mobile_app, enabled: true, push: true, push_detail: "full" }),
  });
});

async function phone(
  data: TestData,
  permissions: Parameters<typeof signedInWithRole>[1],
  device: { token: string; locale?: "en" | "de"; label?: string },
) {
  const person = await signedInWithRole(data, permissions, roleIds);
  const registrationId = uniqueName("reg")
    .replace(/[^A-Za-z0-9_-]/g, "")
    .slice(0, 40);
  const res = await call(deviceRoute, {
    method: "PUT",
    token: person.token,
    body: { pushToken: device.token, locale: device.locale ?? "en", registrationId, label: device.label ?? "Work hub" },
  });
  assert.equal(res.status, 200);
  return { ...person, registrationId };
}

const providerDown = (tag: string): NotificationDraft => ({
  type: "provider_unhealthy",
  params: { provider: `Fake upstream ${tag}` },
  target: { kind: "provider", id: tag },
  audience: { kind: "permission", permission: P.PROVIDERS_READ, orgId: null, platformOnly: true },
  dedupeKey: `it-push:${tag}`,
});

const keyBlocked = (key: { id: string; orgId: string | null; userId: string | null }, tag: string): NotificationDraft => ({
  type: "key_blocked",
  params: { alias: tag, actor: "it-admin" },
  target: { kind: "key", id: key.id },
  audience: { kind: "permission", permission: P.KEYS_READ_ALL, orgId: key.orgId, owners: key.userId ? [key.userId] : [] },
  dedupeKey: `it-push-key:${tag}`,
});

const to = (token: string) => sent.filter((message) => message.to === token);

test("a push carries the label, rid, category channel and nothing private, only to devices that may see the row", async () => {
  const data = new TestData();
  try {
    const acme = await data.org();
    const globex = await data.org();
    const platform = await phone(data, [P.PROVIDERS_READ, P.KEYS_READ, P.KEYS_READ_ALL], { token: "ExponentPushToken[it-platform-1]" });
    const acmeUser = await phone(data, [P.KEYS_READ, P.KEYS_READ_ALL], {
      token: "ExponentPushToken[it-acme-0001]",
      locale: "de",
      label: "Acme hub",
    });
    await db.orm.public.User.where({ id: acmeUser.user.id }).update({ orgId: acme.id });

    const tag = uniqueName("p");
    await publishNotifications(providerDown(tag));
    const [message] = to("ExponentPushToken[it-platform-1]");
    assert.ok(message, "the platform device got the push");
    const row = await db.orm.public.Notification.where({ userId: platform.user.id, dedupeKey: `it-push:${tag}` }).firstOrThrow();
    assert.deepEqual(message, {
      to: "ExponentPushToken[it-platform-1]",
      title: "Provider failing",
      subtitle: "Work hub",
      body: `Fake upstream ${tag} is failing requests`,
      data: {
        v: 1,
        rid: platform.registrationId,
        nid: row.id,
        type: "provider_unhealthy",
        category: "providers",
        target: { kind: "provider", id: tag },
      },
      channelId: "providers",
      categoryId: "llmhub",
      priority: "high",
      interruptionLevel: "active",
      sound: "default",
    });
    assert.equal(to("ExponentPushToken[it-acme-0001]").length, 0, "a company user gets no platform push");
    assert.doesNotMatch(JSON.stringify(sent), /@|lhapp_|example\.test/);

    const globexKey = await data.key({ orgId: globex.id });
    const acmeKey = await data.key({ orgId: acme.id });
    await publishNotifications(keyBlocked(globexKey, uniqueName("g")));
    assert.equal(to("ExponentPushToken[it-acme-0001]").length, 0, "never another company's push");
    await publishNotifications(keyBlocked(acmeKey, "acme-key"));
    const [german] = to("ExponentPushToken[it-acme-0001]");
    assert.deepEqual(
      [german?.title, german?.body, german?.subtitle],
      ["Schlüssel gesperrt", "acme-key wurde von it-admin gesperrt", "Acme hub"],
    );

    await db.orm.public.Session.where({ userId: acmeUser.user.id }).updateAndCount({ platform: "android" });
    await publishNotifications(keyBlocked(acmeKey, "android-key"));
    const android = to("ExponentPushToken[it-acme-0001]").find((entry) => entry.body?.startsWith("android-key"));
    assert.equal(android?.title, "Acme hub: Schlüssel gesperrt");
    assert.equal(android && "subtitle" in android, false);

    await db.orm.public.User.where({ id: acmeUser.user.id }).update({ orgId: globex.id });
    sent.length = 0;
    await publishNotifications(keyBlocked(acmeKey, "moved-away"));
    assert.equal(to("ExponentPushToken[it-acme-0001]").length, 0);
  } finally {
    await data.cleanup();
  }
});

test("quiet hours, mute, push preferences and minimal detail are enforced on the server; security ignores quiet hours and mute", async () => {
  const data = new TestData();
  try {
    const person = await phone(data, [P.KEYS_READ], { token: "ExponentPushToken[it-quiet-001]" });
    const key = await data.key({ userId: person.user.id });
    const hour = new Date().getUTCHours();
    const clock = (value: number) => `${String((value + 24) % 24).padStart(2, "0")}:00`;
    await call(preferencesRoute, {
      method: "PUT",
      token: person.token,
      body: { settings: { quietHours: { enabled: true, start: clock(hour - 1), end: clock(hour + 1), timeZone: "UTC" } } },
    });
    await publishNotifications(keyBlocked(key, "quiet"));
    assert.equal(sent.length, 0, "nothing inside quiet hours");
    assert.equal(
      (
        await db.orm.public.Notification.where({ userId: person.user.id, type: "key_blocked" }).aggregate((a) => ({
          total: a.count(),
        }))
      ).total,
      1,
      "the row is still written",
    );
    await publishNotifications({
      type: "password_changed",
      params: {},
      target: { kind: "account-security", id: "" },
      audience: { kind: "self", userId: person.user.id },
      dedupeKey: `it-security:${person.user.id}`,
    });
    assert.deepEqual(
      sent.map((message) => [message.data.type, message.interruptionLevel]),
      [["password_changed", "time-sensitive"]],
    );

    sent.length = 0;
    await call(preferencesRoute, {
      method: "PUT",
      token: person.token,
      body: { settings: { quietHours: { enabled: false, start: "22:00", end: "07:00", timeZone: "UTC" } } },
    });
    await call(muteRoute, { method: "POST", token: person.token, body: { minutes: 60 } });
    await publishNotifications(keyBlocked(key, "muted"));
    assert.equal(sent.length, 0, "nothing while muted");
    await db.orm.public.NotificationSettings.where({ userId: person.user.id }).update({ mutedUntil: null });

    await call(preferencesRoute, { method: "PUT", token: person.token, body: { categories: { keys: { inApp: true, push: false } } } });
    await publishNotifications(keyBlocked(key, "no-push"));
    assert.equal(sent.length, 0, "push switched off for the category");
    await call(preferencesRoute, { method: "PUT", token: person.token, body: { categories: { keys: { inApp: true, push: true } } } });

    await patchEnterprise({ mobile_app: normalizeMobileApp({ ...(await getEnterprise()).mobile_app, push_detail: "minimal" }) });
    await publishNotifications(keyBlocked(key, "minimal"));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].title, "Keys");
    assert.equal("body" in sent[0], false);

    sent.length = 0;
    await patchEnterprise({ mobile_app: normalizeMobileApp({ ...(await getEnterprise()).mobile_app, push: false }) });
    await publishNotifications(keyBlocked(key, "instance-off"));
    assert.equal(sent.length, 0, "the instance switch stops every push");
  } finally {
    await data.cleanup();
  }
});

test("DeviceNotRegistered from a ticket or a receipt deletes the device; the re-check reminder is pushed once", async () => {
  const restorePush = await preserveSetting("notification_push_state");
  const data = new TestData();
  try {
    const gone = await phone(data, [P.KEYS_READ], { token: "ExponentPushToken[it-gone-0001]" });
    const key = await data.key({ userId: gone.user.id });
    await publishNotifications(keyBlocked(key, "gone"));
    assert.equal((await db.orm.public.PushDevice.where({ userId: gone.user.id }).aggregate((a) => ({ total: a.count() }))).total, 0);

    const kept = await phone(data, [P.KEYS_READ], { token: "ExponentPushToken[it-receipt-1]" });
    const device = await db.orm.public.PushDevice.where({ userId: kept.user.id }).firstOrThrow();
    await db.orm.public.PushTicket.create({
      id: uniqueName("ticket"),
      deviceId: device.id,
      createdAt: new Date(Date.now() - 20 * 60_000),
    });
    await checkPushReceipts();
    assert.ok(receiptRequests.length > 0);
    assert.equal((await db.orm.public.PushDevice.where({ id: device.id }).aggregate((a) => ({ total: a.count() }))).total, 0);

    const sso = await phone(data, [P.KEYS_READ], { token: "ExponentPushToken[it-recheck-1]" });
    const session = await db.orm.public.Session.where({ userId: sso.user.id, kind: "app" }).firstOrThrow();
    await db.orm.public.Session.where({ id: session.id }).update({ secondFactor: "SSO" });
    await db.orm.public.SsoSession.create({
      sessionId: session.id,
      issuer: "https://idp.example.test",
      subject: uniqueName("sub"),
      validatedAt: new Date(Date.now() - 2 * 86_400_000),
    });
    sent.length = 0;
    await pushRecheckReminders();
    await pushRecheckReminders();
    assert.deepEqual(
      sent.map((message) => [message.to, message.data.type, message.data.nid]),
      [["ExponentPushToken[it-recheck-1]", "session_recheck_required", null]],
    );
    sent.length = 0;
    await publishNotifications(keyBlocked(await data.key({ userId: sso.user.id }), "recheck-due"));
    assert.equal(sent.length, 0, "a session that needs the re-check gets no other push");
  } finally {
    await data.cleanup();
    await restorePush();
  }
});

test("the digest uses the person's own current permissions, comes once per period, and needs spend:read", async () => {
  const data = new TestData();
  try {
    const reader = await phone(data, [P.SPEND_READ], { token: "ExponentPushToken[it-digest-1]" });
    const outsider = await signedInWithRole(data, [P.KEYS_READ], roleIds);
    for (const person of [reader, outsider]) {
      await db.orm.public.NotificationSettings.create({
        userId: person.user.id,
        digest: "daily",
        quietTimeZone: "Europe/Berlin",
      });
    }
    const morning = new Date();
    morning.setUTCHours(8, 30, 0, 0);
    await sendDigests(morning);
    await sendDigests(new Date(morning.getTime() + 3600_000));
    const rows = await db.orm.public.Notification.where({ category: "digest" })
      .where((row) => row.userId.in([reader.user.id, outsider.user.id]))
      .all();
    assert.deepEqual(
      rows.map((row) => [row.userId, row.type, row.permission]),
      [[reader.user.id, "digest_daily", P.SPEND_READ]],
    );
    assert.deepEqual(Object.keys(rows[0].params as object).sort(), [
      "errorRatePct",
      "from",
      "incidents",
      "requests",
      "spend",
      "to",
      "topKeys",
      "topModels",
    ]);
    const [push] = to("ExponentPushToken[it-digest-1]");
    assert.equal(push?.interruptionLevel, "passive");
    const early = new Date(morning);
    early.setUTCHours(3, 0, 0, 0);
    await db.orm.public.NotificationSettings.where({ userId: reader.user.id }).update({ digestSentAt: null });
    assert.equal(await sendDigests(new Date(early.getTime() + 86_400_000)), 0, "not before the morning in the person's time zone");
  } finally {
    await data.cleanup();
  }
});
