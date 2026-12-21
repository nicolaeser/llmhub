import assert from "node:assert/strict";
import { test, afterAll, afterEach } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { clearEmbedCache } from "@/lib/embed/snapshot";
import { EMBED_CLIENT_LIMIT, serveEmbed } from "@/lib/embed/serve";
import { embedTokenHash } from "@/lib/embed/tokens";
import {
  createEmbedWidget,
  deleteEmbedWidget,
  loadEmbedWidgets,
  rotateEmbedWidget,
  setEmbedWidgetEnabled,
  updateEmbedWidget,
} from "@/lib/embed/widgets";
import { resetRequestWindows } from "@/lib/rate-limit/window";
import type { Row } from "@/lib/db/types";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import type { EmbedWidgetInput } from "@/types/embed";
import { closeDatabase, uniqueName } from "./support/database";
import { sessionOf, TestData } from "./support/fixtures";

const data = new TestData();
const roleIds: string[] = [];
const models: string[] = [];
const widgetIds: string[] = [];

afterEach(async () => {
  clearEmbedCache();
  resetRequestWindows();
});

afterAll(async () => {
  if (widgetIds.length) await db.orm.public.EmbedWidget.where((row) => row.id.in(widgetIds)).deleteAndCount();
  if (models.length) await db.orm.public.UsageDaily.where((row) => row.model.in(models)).deleteAndCount();
  await data.cleanup();
  if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  await closeDatabase();
});

const INPUT: EmbedWidgetInput = {
  metric: "spend",
  period: "today",
  target: null,
  title: "",
  theme: "auto",
  transparent: false,
  locale: "en",
  size: "compact",
  visual: "sparkline",
  origins: ["https://intranet.example.com"],
  expiresAt: null,
};

let clientCounter = 0;

async function create(session: AuthenticatedSession, input: unknown) {
  const issued = await runAsPrincipal(session, () => createEmbedWidget(input));
  widgetIds.push(issued.id);
  return issued;
}

function request(path: string, ip?: string): Request {
  clientCounter += 1;
  return new Request(`http://localhost${path}`, {
    headers: { "x-forwarded-for": ip ?? `198.51.100.${(clientCounter % 250) + 1}`, "accept-language": "de" },
  });
}

function tokenOf(url: string): string {
  return url.slice(url.lastIndexOf("/") + 1);
}

async function documentOf(token: string, ip?: string) {
  return serveEmbed(request(`/embed/${token}`, ip), token, "document");
}

async function payloadOf(token: string) {
  const response = await serveEmbed(request(`/embed/${token}/data`), token, "data");
  return { status: response.status, body: response.status === 200 ? await response.json() : await response.text() };
}

async function role(permissions: Permission[]) {
  const row = await db.orm.public.Role.create({ name: uniqueName("role"), permissions });
  roleIds.push(row.id);
  return row;
}

async function member(permissions: Permission[], orgId?: string) {
  const user = await data.user(orgId ? { orgId } : {});
  const assigned = await role(permissions);
  const updated = await db.orm.public.User.where({ id: user.id }).update({ roleId: assigned.id });
  assert.ok(updated);
  return { user: updated, role: assigned, session: sessionOf(updated, { permissions }) };
}

async function usage(orgId: string, requests: number, cost: string) {
  const model = uniqueName("embed-model");
  models.push(model);
  await db.orm.public.UsageDaily.create({ day: new Date().toISOString().slice(0, 10), orgId, model, requests, cost });
}

async function rowOf(id: string): Promise<Row<"EmbedWidget">> {
  const row = await db.orm.public.EmbedWidget.where({ id }).first();
  assert.ok(row);
  return row;
}

async function assertMissing(response: Response) {
  assert.equal(response.status, 404);
  assert.equal(await response.text(), "Not found");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.match(response.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
}

test("a created widget serves its number with framing limited to its origins and stores only the token hash", async () => {
  const org = await data.org();
  const owner = await member(["spend:read", "spend:read-all"], org.id);
  await usage(org.id, 4, "2.5");
  const issued = await create(owner.session, INPUT);
  const token = tokenOf(issued.url);
  assert.match(issued.url, /\/embed\/lhw_[A-Za-z0-9_-]{43}$/);
  const row = await rowOf(issued.id);
  assert.equal(row.tokenHash, embedTokenHash(token));
  assert.equal(JSON.stringify(row).includes(token), false);
  assert.equal(row.orgId, org.id);
  assert.equal(row.createdById, owner.user.id);
  assert.deepEqual(row.origins, ["https://intranet.example.com"]);

  const response = await documentOf(token);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-security-policy") ?? "", /frame-ancestors https:\/\/intranet\.example\.com(;|$)/);
  assert.equal(response.headers.get("x-frame-options"), null);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow, noarchive");
  assert.equal(response.headers.get("cache-control"), "private, max-age=15");
  const html = await response.text();
  assert.match(html, /<html lang="en"/);
  assert.match(html, /\$2\.50/);
  assert.equal(html.includes(org.alias), false);
  assert.equal(html.includes(owner.user.username), false);

  const payload = await payloadOf(token);
  assert.equal(payload.status, 200);
  assert.equal(payload.body.state, "ok");
  assert.equal(payload.body.value, 2.5);
  assert.equal(JSON.stringify(payload.body).includes(org.alias), false);

  const audit = await db.orm.public.GatewayAuditLog.where({ objectId: issued.id, action: "embed_widget.create" }).first();
  assert.ok(audit);
  assert.equal(audit.afterJson.includes(token), false);
  assert.equal(audit.afterJson.includes(row.tokenHash), false);
});

test("rotating, disabling, expiring, and deleting answer the same 404 as an unknown token", async () => {
  const owner = await member(["spend:read"]);
  const issued = await create(owner.session, { ...INPUT, origins: [] });
  const first = tokenOf(issued.url);
  const unframed = await documentOf(first);
  assert.equal(unframed.status, 200);
  assert.match(unframed.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);

  const rotated = await runAsPrincipal(owner.session, () => rotateEmbedWidget({ id: issued.id }));
  const second = tokenOf(rotated.url);
  assert.notEqual(second, first);
  await assertMissing(await documentOf(first));
  assert.equal((await documentOf(second)).status, 200);
  assert.ok(await db.orm.public.GatewayAuditLog.where({ objectId: issued.id, action: "embed_widget.rotate" }).first());

  await runAsPrincipal(owner.session, () => setEmbedWidgetEnabled({ id: issued.id, enabled: false }));
  await assertMissing(await documentOf(second));
  assert.equal((await payloadOf(second)).status, 404);
  await runAsPrincipal(owner.session, () => setEmbedWidgetEnabled({ id: issued.id, enabled: true }));
  assert.equal((await documentOf(second)).status, 200);

  await db.orm.public.EmbedWidget.where({ id: issued.id }).update({ expiresAt: new Date(Date.now() - 1000) });
  await assertMissing(await documentOf(second));
  await db.orm.public.EmbedWidget.where({ id: issued.id }).update({ expiresAt: null });

  await assertMissing(await documentOf(`lhw_${"A".repeat(43)}`));
  await assertMissing(await documentOf("not-a-token"));

  await runAsPrincipal(owner.session, () => deleteEmbedWidget({ id: issued.id }));
  await assertMissing(await documentOf(second));
  assert.ok(await db.orm.public.GatewayAuditLog.where({ objectId: issued.id, action: "embed_widget.delete" }).first());
});

test("a creator who loses the permission, is blocked, or is removed gets a neutral unavailable widget", async () => {
  const org = await data.org();
  await usage(org.id, 9, "7.25");
  const owner = await member(["spend:read", "spend:read-all"], org.id);
  const issued = await create(owner.session, { ...INPUT, metric: "requests" });
  const token = tokenOf(issued.url);
  assert.equal((await payloadOf(token)).body.value, 9);

  await db.orm.public.Role.where({ id: owner.role.id }).update({ permissions: ["keys:read"] });
  clearEmbedCache();
  const lost = await payloadOf(token);
  assert.equal(lost.status, 200);
  assert.deepEqual(Object.keys(lost.body).sort(), ["hint", "state"]);
  assert.equal(lost.body.state, "unavailable");
  const html = await (await documentOf(token)).text();
  assert.match(html, /data-state="unavailable"/);
  assert.equal(html.includes(">9<"), false);

  await db.orm.public.Role.where({ id: owner.role.id }).update({ permissions: ["spend:read", "spend:read-all"] });
  assert.equal((await payloadOf(token)).body.state, "ok");
  await db.orm.public.User.where({ id: owner.user.id }).update({ blocked: true });
  assert.equal((await payloadOf(token)).body.state, "unavailable");
  await db.orm.public.User.where({ id: owner.user.id }).update({ blocked: false, credentialsSuspendedAt: new Date() });
  assert.equal((await payloadOf(token)).body.state, "unavailable");
  await db.orm.public.User.where({ id: owner.user.id }).update({ credentialsSuspendedAt: null });

  const other = await data.org();
  await db.orm.public.User.where({ id: owner.user.id }).update({ orgId: other.id });
  assert.equal((await payloadOf(token)).body.state, "unavailable");
  await db.orm.public.User.where({ id: owner.user.id }).update({ orgId: org.id });
  assert.equal((await payloadOf(token)).body.state, "ok");

  await db.orm.public.User.where({ id: owner.user.id }).deleteAndCount();
  assert.equal((await rowOf(issued.id)).createdById, null);
  assert.equal((await payloadOf(token)).body.state, "unavailable");
});

test("company widgets only count their company and stay invisible to other companies", async () => {
  const [mine, theirs] = [await data.org(), await data.org()];
  await usage(mine.id, 3, "1");
  await usage(theirs.id, 50, "40");
  const alice = await member(["spend:read", "spend:read-all"], mine.id);
  const bob = await member(["spend:read", "spend:read-all"], theirs.id);
  const issued = await create(alice.session, { ...INPUT, metric: "requests" });
  assert.equal((await payloadOf(tokenOf(issued.url))).body.value, 3);

  const bobView = await runAsPrincipal(bob.session, () => loadEmbedWidgets());
  assert.equal(
    bobView.widgets.some((widget) => widget.id === issued.id),
    false,
  );
  await assert.rejects(
    runAsPrincipal(bob.session, () => rotateEmbedWidget({ id: issued.id })),
    /NOT_FOUND/,
  );
  await assert.rejects(
    runAsPrincipal(bob.session, () => deleteEmbedWidget({ id: issued.id })),
    /NOT_FOUND/,
  );
  await assert.rejects(
    runAsPrincipal(bob.session, () => updateEmbedWidget({ ...INPUT, id: issued.id })),
    /NOT_FOUND/,
  );
  await assert.rejects(
    runAsPrincipal(alice.session, () => createEmbedWidget({ ...INPUT, metric: "providers_online" })),
    /FORBIDDEN/,
  );
  await assert.rejects(
    runAsPrincipal(alice.session, () => createEmbedWidget({ ...INPUT, metric: "active_keys" })),
    /FORBIDDEN/,
  );
  const aliceView = await runAsPrincipal(alice.session, () => loadEmbedWidgets());
  assert.equal(aliceView.scope, "company");
  assert.deepEqual(aliceView.targets, { company: [], account: [] });
  assert.equal(aliceView.widgets.find((widget) => widget.id === issued.id)?.own, true);
});

test("input validation refuses unsafe origins, missing targets, and bad expiry", async () => {
  const admin = await member(["spend:read", "tenancy:read", "providers:read"]);
  await assert.rejects(
    runAsPrincipal(admin.session, () => createEmbedWidget({ ...INPUT, origins: ["https://ok.example; script-src *"] })),
    /EMBED_ORIGIN_INVALID/,
  );
  await assert.rejects(
    runAsPrincipal(admin.session, () => createEmbedWidget({ ...INPUT, metric: "company_budget" })),
    /EMBED_TARGET_REQUIRED/,
  );
  await assert.rejects(
    runAsPrincipal(admin.session, () => createEmbedWidget({ ...INPUT, metric: "subscription_usage", target: "missing" })),
    /EMBED_TARGET_REQUIRED/,
  );
  await assert.rejects(
    runAsPrincipal(admin.session, () => createEmbedWidget({ ...INPUT, expiresAt: new Date(Date.now() - 1000).toISOString() })),
    /EMBED_EXPIRY_INVALID/,
  );
  await assert.rejects(
    runAsPrincipal(admin.session, () => createEmbedWidget({ ...INPUT, metric: "nope" })),
    /VALIDATION/,
  );

  const org = await data.org({ maxBudget: 100 });
  const issued = await create(admin.session, { ...INPUT, metric: "company_budget", target: org.id, visual: "meter", period: "30d" });
  const row = await rowOf(issued.id);
  assert.equal(row.orgId, null);
  assert.equal(row.target, org.id);
  assert.equal(row.period, "today");
  const payload = await payloadOf(tokenOf(issued.url));
  assert.equal(payload.body.state, "ok");
  assert.equal(payload.body.value, 100);
  assert.equal(payload.body.meter, 0);
});

test("platform overseers can disable or delete other widgets but never rotate or re-enable them", async () => {
  const author = await member(["spend:read"]);
  const overseer = await member(["settings:manage", "spend:read"]);
  const issued = await create(author.session, INPUT);
  const list = await runAsPrincipal(overseer.session, () => loadEmbedWidgets());
  const listed = list.widgets.find((widget) => widget.id === issued.id);
  assert.equal(listed?.own, false);
  assert.equal(listed?.createdBy, author.user.username);
  await assert.rejects(
    runAsPrincipal(overseer.session, () => rotateEmbedWidget({ id: issued.id })),
    /NOT_FOUND/,
  );
  await runAsPrincipal(overseer.session, () => setEmbedWidgetEnabled({ id: issued.id, enabled: false }));
  await assert.rejects(
    runAsPrincipal(overseer.session, () => setEmbedWidgetEnabled({ id: issued.id, enabled: true })),
    /FORBIDDEN/,
  );
  await runAsPrincipal(overseer.session, () => deleteEmbedWidget({ id: issued.id }));
  assert.equal(await db.orm.public.EmbedWidget.where({ id: issued.id }).first(), null);
});

test("clients are rate limited before any token lookup", async () => {
  const ip = "203.0.113.77";
  for (let index = 0; index < EMBED_CLIENT_LIMIT; index += 1) {
    assert.equal((await documentOf("not-a-token", ip)).status, 404);
  }
  const limited = await documentOf("not-a-token", ip);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  assert.equal((await documentOf("not-a-token", "203.0.113.78")).status, 404);
});
