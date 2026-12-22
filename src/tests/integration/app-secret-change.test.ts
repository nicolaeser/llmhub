import assert from "node:assert/strict";
import { afterAll, test } from "bun:test";
import db from "@/lib/db/prisma";
import { verifySecondFactor } from "@/lib/auth/second-factor";
import { open, seal } from "@/lib/crypto";
import { resealStoredSecrets, secretChangeState } from "@/lib/secrets/reseal";
import { SEALED_COLUMNS } from "@/lib/secrets/sealed-columns";
import { OLD_APP_SECRET, recoveryHashWith, sealWith, withPreviousSecret } from "../support/previous-secret";
import { closeDatabase, createUser, uniqueName } from "./support/database";

afterAll(closeDatabase);

const STATE_KEYS = ["app_secret_change", "retired_recovery_keys"];

async function cleanState(): Promise<void> {
  await db.orm.public.Setting.where((row) => row.key.in(STATE_KEYS)).deleteAndCount();
}

test("every stored sealed column can be listed", async () => {
  for (const column of SEALED_COLUMNS) assert.ok(Array.isArray(await column.rows()), column.name);
});

test("stored secrets move to the new APP_SECRET and stay readable without the previous one", async () => {
  await cleanState();
  const settingKey = uniqueName("sealed-setting");
  const foreignKey = uniqueName("foreign-setting");
  const user = await createUser();
  const provider = await db.orm.public.ProviderConnection.create({
    name: uniqueName("provider"),
    kind: "openai",
    baseUrl: "https://api.openai.test/v1",
    apiKey: sealWith(OLD_APP_SECRET, "sk-old"),
  });
  const untouched = seal("sk-current");
  const second = await db.orm.public.ProviderConnection.create({
    name: uniqueName("provider"),
    kind: "openai",
    baseUrl: "https://api.openai.test/v1",
    apiKey: untouched,
  });
  try {
    await db.orm.public.Setting.create({
      key: settingKey,
      value: JSON.stringify({ hook: { secret: sealWith(OLD_APP_SECRET, "hook-secret") }, name: "x" }),
    });
    await db.orm.public.UserTotp.create({
      userId: user.id,
      secret: sealWith(OLD_APP_SECRET, `v1:${user.id}:JBSWY3DPEHPK3PXP`),
      enabledAt: new Date(),
    });
    await db.orm.public.RecoveryCode.createAndCount(
      ["11111111-22222222", "33333333-44444444"].map((code) => ({ userId: user.id, codeHash: recoveryHashWith(OLD_APP_SECRET, code) })),
    );
    await assert.rejects(verifySecondFactor(user.id, { method: "recovery", code: "11111111-22222222" }));
    const now = new Date();
    await withPreviousSecret(OLD_APP_SECRET, async () => {
      assert.equal(await verifySecondFactor(user.id, { method: "recovery", code: "11111111-22222222" }), "RECOVERY");
      const foreign = sealWith("third-app-secret-cccccccccccccccccccccc", "lost");
      await db.orm.public.Setting.create({ key: foreignKey, value: foreign });
      assert.ok((await resealStoredSecrets(now)) >= 3);
      assert.equal((await db.orm.public.Setting.where({ key: foreignKey }).first())?.value, foreign);
      assert.equal(await resealStoredSecrets(new Date(now.getTime() + 60_000)), 0);
      const state = await secretChangeState();
      assert.equal(state?.previous.length, 1);
      assert.ok((state?.unreadable ?? 0) >= 1);
      assert.equal(state?.finishedAt, now.toISOString());
    });
    const moved = await db.orm.public.ProviderConnection.where({ id: provider.id }).select("apiKey").first();
    assert.equal(open(moved?.apiKey ?? ""), "sk-old");
    const same = await db.orm.public.ProviderConnection.where({ id: second.id }).select("apiKey").first();
    assert.equal(same?.apiKey, untouched);
    const setting = await db.orm.public.Setting.where({ key: settingKey }).first();
    assert.equal(open((JSON.parse(setting?.value ?? "") as { hook: { secret: string } }).hook.secret), "hook-secret");
    const totp = await db.orm.public.UserTotp.where({ userId: user.id }).select("secret").first();
    assert.equal(open(totp?.secret ?? ""), `v1:${user.id}:JBSWY3DPEHPK3PXP`);
    assert.equal(await verifySecondFactor(user.id, { method: "recovery", code: "33333333-44444444" }), "RECOVERY");
  } finally {
    await cleanState();
    await db.orm.public.Setting.where((row) => row.key.in([settingKey, foreignKey])).deleteAndCount();
    await db.orm.public.ProviderConnection.where((row) => row.id.in([provider.id, second.id])).deleteAndCount();
    await db.orm.public.User.where({ id: user.id }).deleteAndCount();
  }
});

test("without a previous secret nothing is read or written", async () => {
  await cleanState();
  assert.equal(await resealStoredSecrets(), 0);
  assert.equal(await secretChangeState(), null);
});
