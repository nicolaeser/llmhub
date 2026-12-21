import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { stopLocalCatalogTasks } from "@/lib/gateway/catalog/catalog-tasks";
import { deleteProvider } from "@/lib/providers/connections";
import { closeDatabase, ownerSession, uniqueName } from "./support/database";

afterAll(closeDatabase);

async function provider(name: string) {
  return db.orm.public.ProviderConnection.create({ name: uniqueName(name), kind: "openrouter" });
}

async function group(alias: string, routes: { providerId: string; model: string }[], extra: object = {}) {
  await db.orm.public.ModelGroup.create({
    alias,
    ...extra,
    deployments: (relation) => relation.create(routes.map((route) => ({ kind: "openrouter", ...route }))),
  });
}

test("removing a provider takes its routes and catalog entries and only the groups the catalog owned", async () => {
  const owner = await ownerSession();
  const gone = await provider("gone");
  const kept = await provider("kept");
  const alias = (name: string) => uniqueName(name);
  const names = {
    plain: alias("plain"),
    custom: alias("custom"),
    target: alias("target"),
    caller: alias("caller"),
    shared: alias("shared"),
  };
  try {
    await group(names.plain, [{ providerId: gone.id, model: "openai/gpt-4o" }]);
    await group(names.custom, [{ providerId: gone.id, model: "openai/gpt-4o" }], { billingMode: "custom" });
    await group(names.target, [{ providerId: gone.id, model: "openai/gpt-4o-mini" }]);
    await group(names.caller, [{ providerId: kept.id, model: "openai/gpt-4o" }], { fallbackGroups: [names.target] });
    await group(names.shared, [
      { providerId: gone.id, model: "openai/gpt-4.1" },
      { providerId: kept.id, model: "openai/gpt-4.1" },
    ]);
    await db.orm.public.CatalogEntry.create({ providerId: gone.id, upstreamId: "openai/gpt-4o", alias: names.plain, source: "route" });

    const result = await runAsPrincipal(owner, () => deleteProvider(gone.id));
    stopLocalCatalogTasks();

    assert.equal(result.removedRoutes, 4);
    assert.deepEqual(result.removedGroups, [names.plain]);
    assert.deepEqual([...result.emptyGroups].sort(), [names.custom, names.target].sort());
    assert.equal((await db.orm.public.ProviderConnection.where({ id: gone.id }).all()).length, 0);
    assert.equal((await db.orm.public.CatalogEntry.where({ providerId: gone.id }).all()).length, 0);
    assert.equal((await db.orm.public.ModelGroup.where({ alias: names.plain }).all()).length, 0);
    assert.equal((await db.orm.public.ModelGroup.where((row) => row.alias.in([names.custom, names.target])).all()).length, 2);
    assert.deepEqual(
      (await db.orm.public.Deployment.where({ groupAlias: names.shared }).all()).map((dep) => dep.providerId),
      [kept.id],
    );
    const audit = await db.orm.public.GatewayAuditLog.where({ action: "provider.delete", objectId: gone.id }).firstOrThrow();
    assert.deepEqual(JSON.parse(audit.afterJson ?? "{}").removedGroups, [names.plain]);
  } finally {
    stopLocalCatalogTasks();
    await db.orm.public.ModelGroup.where((row) => row.alias.in(Object.values(names))).deleteAndCount();
    await db.orm.public.ProviderConnection.where((row) => row.id.in([gone.id, kept.id])).deleteAndCount();
    await db.orm.public.User.where({ id: owner.user.id }).deleteAndCount();
  }
});

test("manual cooldown reset clears every held route, whatever the cause", async () => {
  const { resetCooldown } = await import("@/lib/providers/reset-cooldown");
  const { loadProviderHealth } = await import("@/lib/gateway/routing/health-report");
  const { loadKickoffDiagnostics } = await import("@/lib/providers/window-kickoff");
  const { cooldownEnds, recordFailure, recordRejection } = await import("@/lib/gateway/routing/provider-health");
  const owner = await ownerSession();
  const account = await db.orm.public.ProviderConnection.create({ name: uniqueName("claude"), kind: "claude", usageCeiling: 90 });
  const alias = uniqueName("cooling");
  const now = Date.now();
  const until = now + 3_600_000;
  try {
    await db.orm.public.ModelGroup.create({
      alias,
      deployments: (relation) =>
        relation.create(["opus", "fable", "sonnet", "haiku", "depleted"].map((model) => ({ kind: "claude", providerId: account.id, model }))),
    });
    const routes = await db.orm.public.Deployment.where({ groupAlias: alias }).select("id", "model").all();
    const ids = Object.fromEntries(routes.map((route) => [route.model, route.id]));
    recordRejection(ids.haiku, until, now);
    recordRejection(ids.depleted, until, now, { reason: "depleted", status: 402 });
    recordFailure(ids.fable, now, until, { reason: "limit", status: 429, retryAt: until });
    recordFailure(ids.sonnet, now, until);
    recordFailure(ids.opus, now, until);
    const report = await runAsPrincipal(owner, () => loadProviderHealth());
    const row = report.deployments.find((entry) => entry.id === ids.fable);
    assert.equal(row?.providerId, account.id);
    assert.deepEqual(row?.cooldown, { reason: "limit", status: 429, at: now, retryAt: until });
    await db.orm.public.RequestLog.create({ providerId: account.id, endpoint: "internal:kickoff", outcome: "ok", createdAt: new Date(now) });
    const diagnostic = await runAsPrincipal(owner, () => loadKickoffDiagnostics(account.id));
    assert.equal(diagnostic.lastSuccess, now);
    assert.equal(diagnostic.canTest, false);
    const held = await cooldownEnds(Object.values(ids));
    assert.equal(held.size, 5);
    await db.orm.public.ProviderLimitSnapshot.create({
      providerId: account.id,
      fetchedAt: new Date(now),
      nextAt: new Date(until),
      limits: {
        fetchedAt: new Date(now).toISOString(),
        windows: [{ scope: "opus", usedPercent: 100, limitReached: true, windowSeconds: 18_000, resetsAt: new Date(until).toISOString() }],
      },
    });
    const result = await runAsPrincipal(owner, () => resetCooldown({ scope: "account", id: account.id }));
    assert.deepEqual(new Set(result.cleared), new Set(Object.values(ids)));
    assert.equal(result.blocked, 0);
    assert.equal(result.unknown, false);
    assert.equal((await cooldownEnds(Object.values(ids))).size, 0);
    const audit = await db.orm.public.GatewayAuditLog.where({ action: "provider.cooldown_reset", objectId: account.id }).firstOrThrow();
    const before = JSON.parse(audit.beforeJson!) as { cooldowns: { id: string; until: number }[] };
    assert.deepEqual(new Set(before.cooldowns.map((entry) => entry.id)), new Set(Object.values(ids)));
    assert.ok(before.cooldowns.every((entry) => entry.until === held.get(entry.id)));
    assert.deepEqual(new Set(JSON.parse(audit.afterJson!).cleared), new Set(Object.values(ids)));
    assert.equal(audit.actor, owner.user.id);
  } finally {
    await db.orm.public.RequestLog.where({ providerId: account.id }).deleteAndCount();
    await db.orm.public.GatewayAuditLog.where({ objectId: account.id }).deleteAndCount();
    await db.orm.public.ModelGroup.where({ alias }).deleteAndCount();
    await db.orm.public.ProviderConnection.where({ id: account.id }).deleteAndCount();
    await db.orm.public.User.where({ id: owner.user.id }).deleteAndCount();
  }
});
