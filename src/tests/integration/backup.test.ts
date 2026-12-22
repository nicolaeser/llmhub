import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, test } from "bun:test";
import { Client } from "pg";
import { DatabaseInUseError, dropDatabase, restoreDatabase } from "@/lib/backup/database";
import { decryptBackup } from "@/lib/backup/format";
import { checkDump, withDatabase } from "@/lib/backup/postgres";
import { BACKUP_LEASE } from "@/lib/backup/options";
import { runBackupTick } from "@/lib/backup/runner";
import { readBackupState } from "@/lib/backup/state";
import { backupName, backupRuntime, listBackups, readBackupObject } from "@/lib/backup/storage";
import { backupKeyId } from "@/lib/crypto";
import { runAsPrincipal } from "@/lib/auth/delegation";
import db from "@/lib/db/prisma";
import { env } from "@/lib/env";
import { acquireLease, releaseLease } from "@/lib/jobs/lease";
import { loadBackups, saveBackups, testBackups } from "@/lib/settings/backups";
import { resealStoredSecrets } from "@/lib/secrets/reseal";
import { getEnterprise, patchEnterprise } from "@/lib/settings/enterprise";
import type { BackupSettingsInput } from "@/types/backup";
import { OLD_APP_SECRET, subkeyOf, withPreviousSecret } from "../support/previous-secret";
import { closeDatabase, createUser, uniqueName } from "./support/database";
import { fakeS3, serveFakeS3 } from "./support/fake-s3";
import { preserveSetting, sessionOf, TestData } from "./support/fixtures";
import { providePgTools } from "./support/pg-tools";

afterAll(closeDatabase);

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const BUCKET = "it-backup-bucket";
const tools = providePgTools();

const INPUT: BackupSettingsInput = {
  enabled: true,
  interval_hours: 24,
  retention_days: 30,
  include_content: false,
  storage: { preset: "custom", bucket: BUCKET, region: "us-east-1", endpoint: "https://s3.backup.test", prefix: "hub-one", addressing: "path" },
  access_key_id: "backup-id",
  secret_access_key: "backup-secret",
};

async function withSettings(run: () => Promise<void>): Promise<void> {
  const restores = [await preserveSetting("enterprise"), await preserveSetting("backup_state")];
  try {
    await db.orm.public.Setting.where({ key: "backup_state" }).deleteAndCount();
    await patchEnterprise({ backups: { ...INPUT } });
    await run();
  } finally {
    for (const restore of restores) await restore();
  }
}

async function tables(databaseUrl: string, name: string): Promise<number> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    return (await client.query("SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = $1", [name])).rows.length;
  } finally {
    await client.end();
  }
}

async function runtime() {
  const settings = (await getEnterprise()).backups;
  assert.ok(settings);
  const target = backupRuntime(settings);
  assert.ok(target);
  return target;
}

test("settings are saved sealed, audited without the secret, and shown without it", async () => {
  const data = new TestData();
  try {
    await withSettings(async () => {
      const session = await sessionOf(await data.user({ isOwner: false }), { permissions: ["settings:read", "settings:manage"] });
      await runAsPrincipal(session, async () => {
        const saved = await saveBackups({ ...INPUT, secret_access_key: "very-secret-value" });
        assert.equal(saved.secretKeySet, true);
        assert.equal(saved.storageReady, true);
        assert.ok(!JSON.stringify(saved).includes("very-secret-value"));
        const row = await db.orm.public.Setting.where({ key: "enterprise" }).first();
        assert.match((JSON.parse(row?.value ?? "{}") as { backups: { secret_access_key: string } }).backups.secret_access_key, /^enc1:/);
        const audit = await db.orm.public.GatewayAuditLog.where({ actor: session.user.id, action: "settings.backups" }).first();
        assert.ok(audit && !JSON.stringify(audit).includes("very-secret-value"));
        await assert.rejects(saveBackups({ ...INPUT, access_key_id: "", secret_access_key: "" }), /BACKUP_STORAGE_REQUIRED/);
        const s3 = fakeS3(BUCKET);
        assert.equal((await testBackups({ ...INPUT, secret_access_key: "very-secret-value" })).ok, true);
        assert.equal(s3.objects.size, 0);
        assert.deepEqual(await testBackups({ ...INPUT, access_key_id: "someone-else", secret_access_key: "" }), {
          ok: false,
          code: "KEYS_MISSING",
          step: null,
          status: null,
        });
      });
    });
  } finally {
    await data.cleanup();
  }
});

test("a refused upload is recorded, retried later, and leaves no lease behind", async () => {
  await withSettings(async () => {
    const s3 = fakeS3(BUCKET);
    s3.deny.on = true;
    const tick = await runBackupTick();
    assert.equal(tick.created, "");
    assert.ok(["DENIED", "TOOL_MISSING"].includes(tick.failed), tick.failed);
    const state = await readBackupState();
    assert.deepEqual([state.failures, state.running, state.lastFailure?.code], [1, null, tick.failed]);
    assert.equal((await runBackupTick()).skipped, "not_due");
    const token = await acquireLease(BACKUP_LEASE, 60_000);
    assert.ok(token);
    assert.equal((await runBackupTick("manual")).skipped, "busy");
    await releaseLease(BACKUP_LEASE, token);
  });
});

test("listing follows every page and ignores foreign files", async () => {
  await withSettings(async () => {
    const s3 = fakeS3(BUCKET, 2);
    const target = await runtime();
    for (let hour = 0; hour < 5; hour += 1) {
      s3.objects.set(`hub-one/${backupName("database", new Date(Date.UTC(2026, 11, 1, hour)))}`, Buffer.alloc(hour + 1));
    }
    s3.objects.set("hub-one/readme.txt", Buffer.from("x"));
    s3.objects.set(`hub-two/${backupName("database", new Date(Date.UTC(2026, 11, 2)))}`, Buffer.from("x"));
    const listed = await listBackups(target);
    assert.deepEqual(
      listed.map((object) => object.bytes),
      [5, 4, 3, 2, 1],
    );
  });
});

test.skipIf(!tools)("a backup restores into another database without the request contents", async () => {
  const user = await createUser();
  const session = await db.orm.public.Session.create({
    userId: user.id,
    tokenHash: uniqueName("hash"),
    secondFactor: "TOTP",
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  const attachment = uniqueName("attachment");
  await db.orm.public.LogAttachment.create({ id: attachment, contentType: "text/plain", bytes: 1 });
  const folder = await mkdtemp(path.join(tmpdir(), "llmhub-backup-test-"));
  const into = `restore_${Date.now()}`;
  try {
    await withSettings(async () => {
      const s3 = fakeS3(BUCKET);
      const old = `hub-one/${backupName("database", new Date(Date.now() - 40 * 86_400_000))}`;
      s3.objects.set(old, Buffer.from("old"));
      const tick = await runBackupTick();
      assert.match(tick.created, /^llmhub-/);
      assert.equal(tick.pruned, 1);
      assert.ok(!s3.objects.has(old));
      assert.equal((await runBackupTick()).skipped, "not_due");
      const stored = s3.objects.get(`hub-one/${tick.created}`);
      assert.ok(stored && !stored.includes("PGDMP"));

      const owner = await sessionOf(user, { permissions: ["settings:read"] });
      const view = await runAsPrincipal(owner, () => loadBackups());
      assert.deepEqual([view.health, view.backups.length, view.lastSuccess?.name], ["healthy", 1, tick.created]);
      assert.equal(view.settings.access_key_id, "");

      const parts: Buffer[] = [];
      for await (const part of decryptBackup("database", readBackupObject(await runtime(), tick.created))) parts.push(part);
      const file = path.join(folder, "database.dump");
      await writeFile(file, Buffer.concat(parts));
      await checkDump(file);

      const outcome = await restoreDatabase(file, env.DATABASE_URL, { mode: "into", database: into });
      assert.equal(outcome.database, into);
      assert.ok(outcome.signedOut >= 1);
      const client = new Client({ connectionString: withDatabase(env.DATABASE_URL, into) });
      await client.connect();
      try {
        const count = async (sql: string, values: string[]) => (await client.query(sql, values)).rows.length;
        assert.equal(await count('SELECT 1 FROM "User" WHERE id = $1', [user.id]), 1);
        assert.equal(await count('SELECT 1 FROM "Session"', []), 0);
        assert.equal(await count('SELECT 1 FROM "Setting" WHERE key = $1', [BACKUP_LEASE]), 0);
        assert.equal(await count('SELECT 1 FROM "LogAttachment" WHERE id = $1', [attachment]), 0);
      } finally {
        await client.end();
      }
      await assert.rejects(restoreDatabase(file, env.DATABASE_URL, { mode: "into", database: into }), /TARGET_EXISTS/);
      const copy = withDatabase(env.DATABASE_URL, into);
      const blocker = new Client({ connectionString: copy });
      await blocker.connect();
      await assert.rejects(restoreDatabase(file, copy, { mode: "replace" }), (err) => err instanceof DatabaseInUseError);
      await blocker.end();
    });
  } finally {
    await dropDatabase(env.DATABASE_URL, into);
    await rm(folder, { recursive: true, force: true });
    await db.orm.public.LogAttachment.where({ id: attachment }).deleteAndCount();
    await db.orm.public.Session.where({ id: session.id }).deleteAndCount();
    await db.orm.public.User.where({ id: user.id }).deleteAndCount();
  }
});

test("the previous secret is released once secrets are sealed again and its backups are gone", async () => {
  const data = new TestData();
  const restores = [await preserveSetting("app_secret_change"), await preserveSetting("retired_recovery_keys")];
  const oldId = backupKeyId(subkeyOf(OLD_APP_SECRET, "backup")).toString("hex");
  const object = (name: string) => ({ name: `${name}-20261220T000000Z-${oldId}.backup`, bytes: 1 });
  const store = (names: string[]) => {
    const value = JSON.stringify({ objects: names.map(object) });
    const key = "backup_state";
    return db.orm.public.Setting.upsert({ create: { key, value }, update: { value }, conflictOn: { key } });
  };
  try {
    await withSettings(async () => {
      const session = await sessionOf(await data.user({ isOwner: false }), { permissions: ["settings:read"] });
      const secret = async () => (await runAsPrincipal(session, () => loadBackups())).secret;
      assert.deepEqual([(await secret()).previous, (await secret()).removable], [0, false]);
      await withPreviousSecret(OLD_APP_SECRET, async () => {
        await db.orm.public.Setting.where({ key: "app_secret_change" }).deleteAndCount();
        await store(["llmhub", "sign-ins"]);
        assert.equal((await secret()).reencrypted, false);
        await resealStoredSecrets();
        const waiting = await secret();
        assert.deepEqual(
          [waiting.reencrypted, waiting.backupsWithPrevious, waiting.neededUntil, waiting.removable],
          [true, 1, "2027-01-19T00:00:00.000Z", false],
        );
        await store(["sign-ins"]);
        assert.equal((await secret()).removable, true);
      });
    });
  } finally {
    for (const restore of restores) await restore();
    await data.cleanup();
  }
});

function runTool(databaseUrl: string, args: string[]): Promise<{ code: number; output: string }> {
  const flags = ["--preload", "./src/tests/register-server-only.mjs", "src/backup/main.ts", ...args];
  return new Promise((resolve) => {
    execFile(process.execPath, flags, { env: { ...process.env, DATABASE_URL: databaseUrl } }, (err, stdout, stderr) => {
      resolve({ code: err ? Number(err.code ?? 1) : 0, output: `${stdout}${stderr}` });
    });
  });
}

test.skipIf(!tools)("the tool backs up and replaces a stopped hub with the storage from its settings", async () => {
  const s3 = await serveFakeS3(BUCKET);
  const name = `tool_${Date.now()}`;
  const copy = withDatabase(env.DATABASE_URL, name);
  const created: string[] = [name];
  try {
    await withSettings(async () => {
      await patchEnterprise({ backups: { ...INPUT, storage: { ...INPUT.storage, endpoint: s3.endpoint } } });
      const first = await runTool(env.DATABASE_URL, ["create"]);
      assert.equal(first.code, 0, first.output);
      const into = await runTool(env.DATABASE_URL, ["restore", "latest", "--into", name]);
      assert.equal(into.code, 0, into.output);

      const marker = new Client({ connectionString: copy });
      await marker.connect();
      await marker.query('CREATE TABLE "OnlyInTheOldDatabase" (id int)');
      await marker.end();
      const asked = await runTool(copy, ["restore"]);
      assert.deepEqual([asked.code, /Add --yes/.test(asked.output)], [1, true], asked.output);
      const replaced = await runTool(copy, ["restore", "--yes"]);
      assert.equal(replaced.code, 0, replaced.output);
      const kept = /kept as "([^"]+)"/.exec(replaced.output)?.[1];
      assert.ok(kept, replaced.output);
      created.push(kept);
      assert.equal(await tables(copy, "User"), 1);
      assert.equal(await tables(copy, "OnlyInTheOldDatabase"), 0);
      assert.equal(await tables(withDatabase(env.DATABASE_URL, kept), "OnlyInTheOldDatabase"), 1);
    });
  } finally {
    s3.stop();
    for (const database of created) await dropDatabase(env.DATABASE_URL, database);
  }
});
