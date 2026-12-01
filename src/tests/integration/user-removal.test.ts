import assert from "node:assert/strict";
import { after, test } from "node:test";
import db from "@/lib/db/prisma";
import { deleteUser } from "@/lib/auth/users";
import { deleteScimUser } from "@/lib/auth/scim";
import { removeUserWithInternalKeys } from "@/lib/auth/user-removal";
import { closeDatabase, createUser, ownerSession, uniqueName } from "./support/database";

after(closeDatabase);

function keyData(input: { userId: string; orgId?: string; projectId?: string; memberId?: string }) {
  const hash = uniqueName("hash");
  return { ...input, hash, prefix: hash.slice(-8), keyAlias: uniqueName("key") };
}

async function fixture() {
  const org = await db.orm.public.Organization.create({ alias: uniqueName("org") });
  const project = await db.orm.public.Project.create({ alias: uniqueName("project"), orgId: org.id });
  const member = await db.orm.public.Member.create({ name: uniqueName("member"), orgId: org.id });
  const user = await createUser({ orgId: org.id });
  const internal = await db.orm.public.VirtualKey.create(keyData({ userId: user.id, orgId: org.id }));
  const projectKey = await db.orm.public.VirtualKey.create(keyData({ userId: user.id, orgId: org.id, projectId: project.id }));
  const memberKey = await db.orm.public.VirtualKey.create(keyData({ userId: user.id, orgId: org.id, memberId: member.id }));
  const until = new Date(Date.now() + 3_600_000);
  const boosts = await Promise.all(
    [
      { entityType: "key", entityId: internal.id },
      { entityType: "key", entityId: projectKey.id },
      { entityType: "user", entityId: user.id },
    ].map((boost) => db.orm.public.TempBudget.create({ ...boost, amount: "5", until })),
  );
  return { org, project, member, user, internal, projectKey, memberKey, boosts };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function cleanup(data: Fixture, actors: string[] = []) {
  const keyIds = [data.internal.id, data.projectKey.id, data.memberKey.id];
  await db.orm.public.TempBudget.where((row) => row.id.in(data.boosts.map((boost) => boost.id))).deleteAndCount();
  await db.orm.public.VirtualKey.where((row) => row.id.in(keyIds)).deleteAndCount();
  await db.orm.public.GatewayAuditLog.where({ objectId: data.user.id }).deleteAndCount();
  await db.orm.public.User.where((row) => row.id.in([data.user.id, ...actors])).deleteAndCount();
  await db.orm.public.Member.where({ id: data.member.id }).deleteAndCount();
  await db.orm.public.Project.where({ id: data.project.id }).deleteAndCount();
  await db.orm.public.Organization.where({ id: data.org.id }).deleteAndCount();
}

async function remainingKeys(data: Fixture) {
  const keys = await db.orm.public.VirtualKey.where((row) => row.id.in([data.internal.id, data.projectKey.id, data.memberKey.id]))
    .select("id", "userId")
    .all();
  return new Map(keys.map((key) => [key.id, key.userId]));
}

test("deleting a console user revokes their internal keys and boosts and keeps project and person keys", async () => {
  const data = await fixture();
  const session = await ownerSession();
  try {
    await deleteUser(session, data.user.id);

    assert.equal(await db.orm.public.User.where({ id: data.user.id }).first(), null);
    const keys = await remainingKeys(data);
    assert.equal(keys.has(data.internal.id), false);
    assert.equal(keys.get(data.projectKey.id), null);
    assert.equal(keys.get(data.memberKey.id), null);

    const boosts = await db.orm.public.TempBudget.where((row) => row.id.in(data.boosts.map((boost) => boost.id)))
      .select("entityType", "entityId")
      .all();
    assert.deepEqual(boosts, [{ entityType: "key", entityId: data.projectKey.id }]);

    const audit = await db.orm.public.GatewayAuditLog.where({ action: "user.delete", objectId: data.user.id }).firstOrThrow();
    assert.equal(audit.actor, session.user.id);
    assert.deepEqual(JSON.parse(audit.afterJson), { revokedKeys: 1, providerId: null });
    assert.equal(JSON.parse(audit.beforeJson).username, data.user.username);
  } finally {
    await cleanup(data, [session.user.id]);
  }
});

test("SCIM deprovisioning revokes internal keys the same way", async () => {
  const data = await fixture();
  try {
    await deleteScimUser(data.user.id, { providerId: null, orgId: null, settings: null });

    const keys = await remainingKeys(data);
    assert.deepEqual([...keys.keys()].sort(), [data.projectKey.id, data.memberKey.id].sort());
    const audit = await db.orm.public.GatewayAuditLog.where({ action: "scim.user.delete", objectId: data.user.id }).firstOrThrow();
    assert.deepEqual(JSON.parse(audit.afterJson), { revokedKeys: 1, providerId: null });
  } finally {
    await cleanup(data);
  }
});

test("key revocation rolls back when the user cannot be deleted", async () => {
  const data = await fixture();
  try {
    await db.orm.public.User.where({ id: data.user.id }).updateAndCount({ isOwner: true });

    await assert.rejects(removeUserWithInternalKeys(data.user.id));

    assert.ok(await db.orm.public.User.where({ id: data.user.id }).first());
    const keys = await remainingKeys(data);
    assert.equal(keys.get(data.internal.id), data.user.id);
    const { boosts } = await db.orm.public.TempBudget.where((row) => row.id.in(data.boosts.map((boost) => boost.id))).aggregate(
      (aggregate) => ({ boosts: aggregate.count() }),
    );
    assert.equal(boosts, data.boosts.length);
  } finally {
    await cleanup(data);
  }
});
