import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { containsPattern } from "@/lib/db/like";
import { createFirstAdmin } from "@/lib/bootstrap/first-admin";
import { clientBucket } from "@/lib/http/client-ip";
import { closeDatabase, createUser, uniqueName } from "./support/database";
import { documentationAddress } from "./support/factors";
import { setRequestHeaders } from "./support/next-request.mjs";

afterAll(closeDatabase);

function ownerInput() {
  const username = uniqueName("owner");
  return { username, email: `${username}@example.test`, password: `Setup-${randomBytes(12).toString("hex")}-9z` };
}

test("setup refuses to create a second owner once any user exists", async () => {
  const existing = await createUser();
  const ip = documentationAddress();
  const input = ownerInput();
  setRequestHeaders({ "x-forwarded-for": `198.51.100.7, ${ip}` });
  try {
    const result = await createFirstAdmin(input);

    assert.deepEqual(result, { ok: false, error: "SETUP_ALREADY_COMPLETE" });
    assert.equal(
      (await db.orm.public.User.where((row, { fns }) => fns.or(row.email.eq(input.email), row.username.eq(input.username))).all())
        .length,
      0,
    );
    assert.equal(
      (
        await db.orm.public.GatewayAuditLog.where({ action: "setup.owner_created" })
          .where((row) => row.afterJson.like(containsPattern(input.email)))
          .all()
      ).length,
      0,
    );
  } finally {
    await db.orm.public.LoginAttempt.where({ key: `setup:${clientBucket(ip)}` }).deleteAndCount();
    await db.orm.public.User.where((row, { fns }) => fns.or(row.id.eq(existing.id), row.email.eq(input.email))).deleteAndCount();
  }
});

test("setup reports input problems with their policy codes and allows ten attempts per client", async () => {
  const ip = documentationAddress();
  setRequestHeaders({ "x-forwarded-for": ip });
  try {
    const input = ownerInput();
    assert.deepEqual(await createFirstAdmin({ ...input, password: "short1" }), { ok: false, error: "WEAK_PASSWORD" });
    assert.deepEqual(await createFirstAdmin({ ...input, password: `${input.username}-Aa1` }), {
      ok: false,
      error: "PASSWORD_GUESSABLE",
    });
    for (let attempt = 2; attempt < 10; attempt += 1) {
      assert.deepEqual(await createFirstAdmin({ ...input, email: "not-an-email" }), { ok: false, error: "VALIDATION" });
    }
    assert.deepEqual(await createFirstAdmin(input), { ok: false, error: "RATE_LIMITED" });
    assert.equal((await db.orm.public.User.where({ email: input.email }).all()).length, 0);
  } finally {
    await db.orm.public.LoginAttempt.where({ key: `setup:${clientBucket(ip)}` }).deleteAndCount();
  }
});

test("racing setup requests on an empty user table create exactly one owner and no session", async () => {
  if (((await db.orm.public.User.all()).length) > 0) {
    console.warn("skipped: the user table is not empty");
    return;
  }
  const clients = [documentationAddress(), documentationAddress(), documentationAddress()];
  const inputs = clients.map(() => ownerInput());
  try {
    const results = await Promise.all(
      inputs.map((input, index) => {
        setRequestHeaders({ "x-forwarded-for": clients[index] });
        return createFirstAdmin(input);
      }),
    );

    assert.deepEqual(
      results.map((result) => (result.ok ? "ok" : result.error)).sort(),
      ["SETUP_ALREADY_COMPLETE", "SETUP_ALREADY_COMPLETE", "ok"],
    );
    const owners = await db.orm.public.User.where((row) => row.email.in(inputs.map((input) => input.email)))
      .include("role")
      .all();
    assert.equal(owners.length, 1);
    const [owner] = owners;
    assert.equal(owner.isOwner, true);
    assert.equal(owner.role?.templateKey, "admin");
    assert.equal((await db.orm.public.Session.where({ userId: owner.id }).all()).length, 0);
    assert.equal((await db.orm.public.LoginChallenge.where({ userId: owner.id, purpose: "ENROLL" }).all()).length, 1);
    assert.equal((await db.orm.public.GatewayAuditLog.where({ action: "setup.owner_created", objectId: owner.id }).all()).length, 1);
  } finally {
    const created = await db.orm.public.User.where((row) => row.email.in(inputs.map((input) => input.email)))
      .select("id")
      .all();
    const createdIds = created.length ? created.map((user) => user.id) : ["it-no-match"];
    await db.orm.public.GatewayAuditLog.where((row) => row.objectId.in(createdIds)).deleteAndCount();
    await db.orm.public.User.where((row) => row.id.in(createdIds)).deleteAndCount();
    await db.orm.public.LoginAttempt.where((row) => row.key.in(clients.map((ip) => `setup:${clientBucket(ip)}`))).deleteAndCount();
  }
});
