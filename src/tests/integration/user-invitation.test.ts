import "./support/mail-env";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import prisma from "@/lib/db/prisma";
import { inviteUser } from "@/lib/auth/users";
import { closeDatabase, ownerSession, uniqueName } from "./support/database";

after(closeDatabase);

test("an invitation that cannot be sent leaves no user, token, or audit row behind", async () => {
  const owner = await ownerSession();
  const role = await prisma.role.create({ data: { name: uniqueName("invite-role"), permissions: ["logs:read"] } });
  const username = uniqueName("invitee").slice(0, 30);
  const email = `${username}@example.test`;
  try {
    await assert.rejects(
      inviteUser(owner, { username, email, roleId: role.id }),
      (error: unknown) => error instanceof Error && error.message === "INVITATION_NOT_SENT",
    );
    assert.equal(await prisma.user.findUnique({ where: { email } }), null);
    assert.equal(await prisma.passwordResetToken.count({ where: { user: { email } } }), 0);
    assert.equal(await prisma.gatewayAuditLog.count({ where: { actor: owner.user.id, action: "user.create" } }), 0);
  } finally {
    await prisma.user.deleteMany({ where: { email } });
    await prisma.role.delete({ where: { id: role.id } });
    await prisma.user.delete({ where: { id: owner.user.id } });
  }
});
