import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { POST } from "@/app/internal-api/playground/chat/route";
import { SESSION_COOKIE } from "@/lib/auth/cookie";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createSession } from "@/lib/auth/session";
import { incrementRateWindow } from "@/lib/rate-limit/shared";
import { closeDatabase, createUser, uniqueName } from "./support/database";
import { cookies, setRequestHeaders } from "./support/next-request.mjs";

afterAll(closeDatabase);

async function loggedRequests(userId: string): Promise<number> {
  return (await db.orm.public.RequestLog.where({ userId }).aggregate((aggregate) => ({ logs: aggregate.count() }))).logs;
}

test("the playground admits the signed-in user through their budget before it routes the request", async () => {
  const role = await db.orm.public.Role.create({ name: uniqueName("role"), permissions: [PERMISSIONS.PLAYGROUND_USE] });
  const user = await createUser();
  const model = uniqueName("model");
  try {
    await db.orm.public.User.where({ id: user.id }).update({ roleId: role.id, maxBudget: "1", spend: "1" });
    const { cookie } = await createSession(user.id, "TOTP", { ipAddress: null, userAgent: null });
    setRequestHeaders({});
    (await cookies()).set(SESSION_COOKIE, cookie);
    const chat = () =>
      POST(
        new Request("http://localhost:3000/internal-api/playground/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, messages: [{ role: "user", content: "hello" }] }),
        }),
      );

    const spent = await chat();
    assert.equal(spent.status, 429);
    assert.equal((await spent.json()).detail, "user budget exceeded");
    assert.equal((await incrementRateWindow(user.id, 0, 0)).rpm, 0);
    assert.equal(await loggedRequests(user.id), 0);

    await db.orm.public.User.where({ id: user.id }).update({ spend: "0" });
    const funded = await chat();
    assert.equal(funded.status, 404);
    assert.equal((await funded.json()).code, "MODEL_NOT_FOUND");
    assert.equal(await loggedRequests(user.id), 1);
    assert.equal((await incrementRateWindow(user.id, 0, 0)).rpm, 1);
  } finally {
    await db.orm.public.RequestLog.where({ userId: user.id }).deleteAndCount();
    await db.orm.public.UsageDaily.where({ userId: user.id }).deleteAndCount();
    await db.orm.public.SpendEvent.where({ userId: user.id }).deleteAndCount();
    await db.orm.public.User.where({ id: user.id }).delete();
    await db.orm.public.Role.where({ id: role.id }).delete();
  }
});
