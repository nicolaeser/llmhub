import "./support/recorded-prisma";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mailEnabled } from "@/lib/mail/send";
import { inviteUser } from "@/lib/auth/users";
import type { User } from "@/generated/prisma/client";
import type { AuthenticatedSession } from "@/types/auth";
import { permissions } from "@/lib/auth/permissions";
import { recordedPrisma } from "./support/recorded-prisma";

const owner: AuthenticatedSession = {
  error: false,
  sessionId: "s",
  user: { id: "owner-1", username: "owner" } as User,
  isOwner: true,
  role: null,
  permissions: [...permissions],
  secondFactor: "TOTP",
  ipAddress: null,
  userAgent: null,
};

test("inviting a user without email delivery fails before anything is written", async () => {
  assert.equal(mailEnabled(), false);
  recordedPrisma.reset();
  await assert.rejects(
    inviteUser(owner, { username: "new-user", email: "new.user" + "@" + "example.test", roleId: "role-1" }),
    (error: unknown) => error instanceof Error && error.message === "MAIL_DISABLED",
  );
  assert.deepEqual(recordedPrisma.calls, []);
});

test("inviting a user never accepts a password", async () => {
  recordedPrisma.reset();
  await assert.rejects(
    inviteUser(owner, { username: "new-user", email: "new.user" + "@" + "example.test", roleId: "role-1", password: "Example-passw0rd-value" }),
    (error: unknown) => error instanceof Error && error.message === "VALIDATION",
  );
  assert.deepEqual(recordedPrisma.calls, []);
});
