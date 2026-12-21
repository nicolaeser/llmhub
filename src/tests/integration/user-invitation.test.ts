import "./support/mail-env";
import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { inviteUser } from "@/lib/auth/users";
import { closeDatabase, ownerSession, uniqueName } from "./support/database";

afterAll(closeDatabase);

test("an invitation that cannot be sent leaves no user, token, or audit row behind", async () => {
  const owner = await ownerSession();
  const role = await db.orm.public.Role.create({ name: uniqueName("invite-role"), permissions: ["logs:read"] });
  const username = uniqueName("invitee").slice(0, 30);
  const email = `${username}@example.test`;
  try {
    await assert.rejects(
      inviteUser(owner, { username, email, roleId: role.id }),
      (error: unknown) => error instanceof Error && error.message === "INVITATION_NOT_SENT",
    );
    assert.equal(await db.orm.public.User.where({ email }).first(), null);
    const tokens = await db.orm.public.PasswordResetToken.where((token) => token.user.some({ email })).aggregate((aggregate) => ({
      rows: aggregate.count(),
    }));
    assert.equal(tokens.rows, 0);
    const audits = await db.orm.public.GatewayAuditLog.where({ actor: owner.user.id, action: "user.create" }).aggregate(
      (aggregate) => ({ rows: aggregate.count() }),
    );
    assert.equal(audits.rows, 0);
  } finally {
    await db.orm.public.User.where({ email }).deleteAndCount();
    await db.orm.public.Role.where({ id: role.id }).deleteAndCount();
    await db.orm.public.User.where({ id: owner.user.id }).deleteAndCount();
  }
});
