import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { publishNotifications } from "@/lib/notifications/publish";
import { loadBudgetHolders, notifyBudgetThresholds } from "@/lib/notifications/detect-budgets";
import { notifySecurityActivity } from "@/lib/notifications/detect-security";
import { GET as feedRoute } from "@/app/api/app/v1/notifications/route";
import { POST as readRoute } from "@/app/api/app/v1/notifications/read/route";
import { DELETE as dismissRoute } from "@/app/api/app/v1/notifications/[id]/route";
import { GET as preferencesRoute, PUT as savePreferencesRoute } from "@/app/api/app/v1/notifications/preferences/route";
import { DELETE as unmuteRoute, POST as muteRoute } from "@/app/api/app/v1/notifications/mute/route";
import { DELETE as removeDeviceRoute, PUT as deviceRoute } from "@/app/api/app/v1/devices/current/route";
import { GET as unknownRoute } from "@/app/api/app/v1/[...path]/route";
import { appCall as call, signedInWithRole } from "./support/app-api";
import { closeDatabase, uniqueName } from "./support/database";
import { preserveSetting, TestData } from "./support/fixtures";
import type { NotificationDraft, NotificationItem } from "@/types/notifications";

const P = PERMISSIONS;
const roleIds: string[] = [];

afterAll(async () => {
  if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  await closeDatabase();
});

async function feed(token: string, search = "") {
  const res = await call(feedRoute, { token, search });
  assert.equal(res.status, 200);
  return res.data as { items: NotificationItem[]; unread: number; head: string | null; next: string | null; more: boolean };
}

function keyBlocked(key: { id: string; userId: string | null; orgId: string | null }, alias: string): NotificationDraft {
  return {
    type: "key_blocked",
    params: { alias, actor: "it-admin" },
    target: { kind: "key", id: key.id },
    audience: { kind: "permission", permission: P.KEYS_READ_ALL, orgId: key.orgId, owners: key.userId ? [key.userId] : [] },
    dedupeKey: `it-key-blocked:${key.id}`,
  };
}

async function people(data: TestData) {
  const [acme, globex] = [await data.org(), await data.org()];
  const platform = await signedInWithRole(
    data,
    [P.KEYS_READ, P.KEYS_READ_ALL, P.PROVIDERS_READ, P.TENANCY_READ, P.SPEND_READ, P.SPEND_READ_ALL],
    roleIds,
  );
  const acmeAdmin = await signedInWithRole(data, [P.KEYS_READ, P.KEYS_READ_ALL, P.TENANCY_READ, P.SPEND_READ], roleIds);
  const globexAdmin = await signedInWithRole(data, [P.KEYS_READ, P.KEYS_READ_ALL, P.TENANCY_READ, P.SPEND_READ], roleIds);
  const owner = await signedInWithRole(data, [P.KEYS_READ], roleIds);
  const bystander = await signedInWithRole(data, [P.SPEND_READ], roleIds);
  await db.orm.public.User.where((row) => row.id.in([acmeAdmin.user.id, owner.user.id])).updateAndCount({ orgId: acme.id });
  await db.orm.public.User.where({ id: globexAdmin.user.id }).update({ orgId: globex.id });
  return { acme, globex, platform, acmeAdmin, globexAdmin, owner, bystander };
}

test("recipients follow the subject's scope and the feed filters again with the reader's current permissions", async () => {
  const data = new TestData();
  try {
    const team = await people(data);
    const key = await data.key({ orgId: team.acme.id, userId: team.owner.user.id });
    const alias = uniqueName("alias");
    assert.ok((await publishNotifications(keyBlocked(key, alias))) >= 3);
    await publishNotifications({
      type: "provider_unhealthy",
      params: { provider: "Fake upstream" },
      target: { kind: "provider", id: "p1" },
      audience: { kind: "permission", permission: P.PROVIDERS_READ, orgId: null, platformOnly: true },
      dedupeKey: `it-provider:${alias}`,
    });

    const seen = async (token: string) =>
      (await feed(token)).items.filter((item) => item.params.alias === alias || item.params.provider === "Fake upstream");
    assert.deepEqual((await seen(team.platform.token)).map((item) => item.type).sort(), ["key_blocked", "provider_unhealthy"]);
    assert.deepEqual(
      (await seen(team.acmeAdmin.token)).map((item) => item.type),
      ["key_blocked"],
    );
    assert.deepEqual(
      (await seen(team.owner.token)).map((item) => item.type),
      ["key_blocked"],
    );
    assert.deepEqual(await seen(team.globexAdmin.token), [], "another company never sees it");
    assert.deepEqual(await seen(team.bystander.token), []);

    const item = (await seen(team.acmeAdmin.token))[0];
    assert.equal(item.title, "Key blocked");
    assert.equal(item.body, `${alias} was blocked by it-admin`);
    assert.deepEqual(item.target, { kind: "key", id: key.id });
    assert.equal(item.severity, "warning");
    assert.equal(item.category, "keys");

    const role = await db.orm.public.User.where({ id: team.platform.user.id }).select("roleId").firstOrThrow();
    await db.orm.public.Role.where({ id: role.roleId as string }).update({ permissions: [P.KEYS_READ, P.PROVIDERS_READ] });
    assert.deepEqual(
      (await seen(team.platform.token)).map((item) => item.type),
      ["provider_unhealthy"],
      "a removed permission hides the row",
    );
    await db.orm.public.User.where({ id: team.acmeAdmin.user.id }).update({ orgId: team.globex.id });
    assert.deepEqual(await seen(team.acmeAdmin.token), [], "moving to another company hides the old company's rows");
  } finally {
    await data.cleanup();
  }
});

test("a condition notifies once per transition, thresholds are per user, and preferences silence a category", async () => {
  const data = new TestData();
  try {
    const team = await people(data);
    const key = await data.key({ orgId: team.acme.id, userId: team.owner.user.id, maxBudget: 10 });
    await db.orm.public.VirtualKey.where({ id: key.id }).update({ spend: "8.5" });
    await db.orm.public.NotificationSettings.create({ userId: team.acmeAdmin.user.id, budgetThresholds: [85] });
    const run = async () => notifyBudgetThresholds(await loadBudgetHolders(), [50, 80, 100]);
    await run();
    await run();
    const rows = await db.orm.public.Notification.where({ type: "budget_threshold", subjectId: key.id }).all();
    const byUser = new Map(rows.map((row) => [row.userId, (row.params as { threshold: number }).threshold]));
    assert.equal(rows.length, byUser.size, "one row per person");
    assert.equal(byUser.get(team.owner.user.id), 80);
    assert.equal(byUser.get(team.acmeAdmin.user.id), 85);
    assert.equal(byUser.has(team.globexAdmin.user.id), false);

    await db.orm.public.VirtualKey.where({ id: key.id }).update({ spend: "10" });
    await run();
    const full = await db.orm.public.Notification.where({ type: "budget_threshold", subjectId: key.id, userId: team.owner.user.id }).all();
    assert.deepEqual(full.map((row) => (row.params as { threshold: number }).threshold).sort(), [100, 80]);
    assert.equal(full.find((row) => (row.params as { threshold: number }).threshold === 100)?.severity, "critical");

    const saved = await call(savePreferencesRoute, {
      method: "PUT",
      token: team.owner.token,
      body: { categories: { keys: { inApp: false, push: false }, security: { inApp: false, push: false } } },
    });
    assert.equal(saved.status, 200);
    const categories = (saved.data as { categories: { id: string; inApp: boolean; push: boolean; available: boolean }[] }).categories;
    assert.deepEqual(
      categories.find((entry) => entry.id === "security"),
      { id: "security", available: true, inApp: true, push: false },
    );
    assert.equal(categories.find((entry) => entry.id === "limits")?.available, false);
    await publishNotifications(keyBlocked(key, "silenced"));
    assert.equal(
      (
        await db.orm.public.Notification.where({ userId: team.owner.user.id, type: "key_blocked" }).aggregate((a) => ({
          total: a.count(),
        }))
      ).total,
      0,
    );
    assert.equal(
      (
        await db.orm.public.Notification.where({ userId: team.acmeAdmin.user.id, type: "key_blocked" }).aggregate((a) => ({
          total: a.count(),
        }))
      ).total,
      1,
    );
  } finally {
    await data.cleanup();
  }
});

test("paging, polling, read, dismiss and the dismissed row still blocking its dedupe key", async () => {
  const data = new TestData();
  try {
    const { owner } = await people(data);
    const key = await data.key({ userId: owner.user.id });
    for (let index = 0; index < 5; index += 1) {
      await publishNotifications({ ...keyBlocked(key, `page-${index}`), dedupeKey: `it-page:${key.id}:${index}` });
    }
    const first = await feed(owner.token, "?limit=2");
    assert.equal(first.items.length, 2);
    assert.equal(first.unread, 5);
    assert.ok(first.head && first.next);
    assert.equal(first.items[0].params.alias, "page-4");
    const second = await feed(owner.token, `?limit=2&before=${first.next}`);
    assert.deepEqual(
      second.items.map((item) => item.params.alias),
      ["page-2", "page-1"],
    );
    const empty = await feed(owner.token, `?after=${first.head}`);
    assert.deepEqual([empty.items.length, empty.more, empty.head], [0, false, first.head]);
    await publishNotifications({ ...keyBlocked(key, "page-5"), dedupeKey: `it-page:${key.id}:5` });
    await publishNotifications({ ...keyBlocked(key, "page-6"), dedupeKey: `it-page:${key.id}:6` });
    const polled = await feed(owner.token, `?limit=1&after=${first.head}`);
    assert.deepEqual([polled.items.map((item) => item.params.alias), polled.more], [["page-5"], true]);

    const read = await call(readRoute, { method: "POST", token: owner.token, body: { ids: [first.items[0].id] } });
    assert.deepEqual(read.data, { unread: 6 });
    const bad = await call(readRoute, { method: "POST", token: owner.token, body: { ids: ["x"], all: true } });
    assert.equal(bad.status, 422);
    const target = first.items[1];
    const removed = await call(dismissRoute, { method: "DELETE", token: owner.token, params: { id: target.id } });
    assert.equal(removed.status, 204);
    assert.equal((await call(dismissRoute, { method: "DELETE", token: owner.token, params: { id: target.id } })).status, 404);
    assert.equal(
      (await feed(owner.token)).items.some((item) => item.id === target.id),
      false,
    );
    const kept = await db.orm.public.Notification.where({ id: target.id }).firstOrThrow();
    assert.ok(kept.dismissedAt && kept.readAt);
    assert.equal(kept.permission, null);
    assert.equal(await publishNotifications({ ...keyBlocked(key, "again"), dedupeKey: `it-page:${key.id}:3` }), 0);
    const all = await call(readRoute, { method: "POST", token: owner.token, body: { all: true } });
    assert.deepEqual(all.data, { unread: 0 });
    const garbage = await call(feedRoute, { token: owner.token, search: "?before=bm90LWEtY3Vyc29y" });
    assert.equal(garbage.status, 422);
  } finally {
    await data.cleanup();
  }
});

test("account security rows come from new events and sessions after the stored cursor, to the account only", async () => {
  const restore = await preserveSetting("notification_security_cursor");
  const data = new TestData();
  try {
    await db.orm.public.Setting.where({ key: "notification_security_cursor" }).deleteAndCount();
    assert.equal(await notifySecurityActivity(), 0, "the first run only sets the cursor");
    const { owner, platform } = await people(data);
    await db.orm.public.UserSecurityEvent.create({ userId: owner.user.id, actor: "self", action: "password.changed" });
    await db.orm.public.UserSecurityEvent.create({ userId: owner.user.id, actor: "self", action: "workspace.select" });
    await notifySecurityActivity(new Date(Date.now() + 1000));
    const ownRows = await db.orm.public.Notification.where({ userId: owner.user.id, category: "security" }).all();
    assert.deepEqual(ownRows.map((row) => row.type).sort(), ["app_device_added", "password_changed"]);
    const device = ownRows.find((row) => row.type === "app_device_added");
    assert.deepEqual(device?.params, { deviceName: "Integration phone", platform: "ios" });
    assert.equal(
      (
        await db.orm.public.Notification.where({ userId: platform.user.id, type: "password_changed" }).aggregate((a) => ({
          total: a.count(),
        }))
      ).total,
      0,
    );
    assert.equal(await notifySecurityActivity(new Date(Date.now() + 2000)), 0, "nothing twice");
  } finally {
    await data.cleanup();
    await restore();
  }
});

test("alert settings, mute, devices and the catch-all", async () => {
  const data = new TestData();
  try {
    const { owner } = await people(data);
    const settings = {
      quietHours: { enabled: true, start: "22:00", end: "06:30", timeZone: "Europe/Berlin" },
      digest: "daily",
      budgetThresholds: [50, 90],
      limitThresholds: null,
    };
    const saved = await call(savePreferencesRoute, { method: "PUT", token: owner.token, body: { settings } });
    assert.equal(saved.status, 200);
    assert.deepEqual((saved.data as { settings: unknown }).settings, { ...settings, mutedUntil: null });
    const invalid = await call(savePreferencesRoute, {
      method: "PUT",
      token: owner.token,
      body: { settings: { quietHours: { ...settings.quietHours, timeZone: "Mars/Olympus" } } },
    });
    assert.equal(invalid.status, 422);
    const muted = await call(muteRoute, { method: "POST", token: owner.token, body: { minutes: 60 } });
    assert.ok(Date.parse((muted.data as { mutedUntil: string }).mutedUntil) > Date.now() + 59 * 60_000);
    assert.equal((await call(muteRoute, { method: "POST", token: owner.token, body: { minutes: 5 } })).status, 422);
    assert.equal((await call(unmuteRoute, { method: "DELETE", token: owner.token })).status, 204);

    const device = { pushToken: "ExponentPushToken[it-abcdefghij]", locale: "de", registrationId: "it-registration-0001", label: "Work hub" };
    assert.deepEqual((await call(deviceRoute, { method: "PUT", token: owner.token, body: device })).data, { registered: true });
    const preferences = await call(preferencesRoute, { token: owner.token });
    assert.deepEqual((preferences.data as { push: unknown }).push, { instanceEnabled: false, deviceRegistered: true });
    assert.equal((await call(deviceRoute, { method: "PUT", token: owner.token, body: { ...device, pushToken: "nope" } })).status, 422);
    const stored = await db.orm.public.PushDevice.where({ userId: owner.user.id }).firstOrThrow();
    await db.orm.public.Session.where({ id: stored.sessionId }).deleteAndCount();
    assert.equal(
      (await db.orm.public.PushDevice.where({ id: stored.id }).aggregate((a) => ({ total: a.count() }))).total,
      0,
      "the device goes with its session",
    );
    assert.equal((await call(removeDeviceRoute, { method: "DELETE", token: owner.token })).status, 401);

    assert.equal((await call(unknownRoute, { params: { path: "nope" } })).status, 401);
    const other = await signedInWithRole(data, [], roleIds);
    const unknown = await call(unknownRoute, { token: other.token, params: { path: "nope" } });
    assert.deepEqual([unknown.status, unknown.code], [404, "NOT_FOUND"]);
  } finally {
    await data.cleanup();
  }
});
