import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "bun:test";
import { parseCommand } from "@/backup/arguments";
import { BackupError } from "@/lib/backup/errors";
import { decryptBackup, encryptBackup } from "@/lib/backup/format";
import { connectionEnv, databaseName, dumpArguments, withDatabase } from "@/lib/backup/postgres";
import { alertDue, backupDue, backupHealth, expiredBackups, nextBackupAt } from "@/lib/backup/schedule";
import { DEFAULT_BACKUPS, normalizeBackups } from "@/lib/backup/settings";
import { parseBackupState } from "@/lib/backup/state";
import { backupName, ownKeyIds, parseBackupName } from "@/lib/backup/storage";
import { backupKeyId } from "@/lib/crypto";
import { nextBackupSettings } from "@/lib/settings/backups";
import type { BackupObject, BackupState } from "@/types/backup";
import { OLD_APP_SECRET, subkeyOf, withPreviousSecret } from "./support/previous-secret";

const MIB = 1024 * 1024;
const HOUR = 3_600_000;
const NOW = new Date("2026-12-22T12:00:00.000Z");

async function collect(source: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const part of source) parts.push(part);
  return Buffer.concat(parts);
}

function* sliced(data: Buffer, size: number): Generator<Buffer> {
  for (let at = 0; at < data.length; at += size) yield data.subarray(at, at + size);
}

const failsWith = (code: string) => (err: unknown) => err instanceof BackupError && err.code === code;

function state(patch: Partial<BackupState> = {}): BackupState {
  return { ...parseBackupState(null), ...patch };
}

function success(startedAt: Date): BackupState["lastSuccess"] {
  const at = startedAt.toISOString();
  return { startedAt: at, finishedAt: at, name: "x", bytes: 1, includesContent: false, trigger: "schedule" };
}

test("a backup file round-trips for every size around the chunk border", async () => {
  for (const size of [0, 1, MIB - 1, MIB, MIB + 1, 2 * MIB, 2 * MIB + 7]) {
    const plain = randomBytes(size);
    const sealed = await collect(encryptBackup("database", sliced(plain, 300_001)));
    assert.ok(!size || !sealed.includes(plain.subarray(0, 64)) || size < 8);
    assert.ok((await collect(decryptBackup("database", sliced(sealed, 77_777)))).equals(plain), `size ${size}`);
  }
});

test("damaged, cut, extended, and foreign backup files are refused", async () => {
  const sealed = await collect(encryptBackup("database", [randomBytes(2 * MIB + 10)]));
  const chunk = MIB + 16;
  const head = 34;
  const open = (data: Buffer) => collect(decryptBackup("database", [data]));
  const flipped = Buffer.from(sealed);
  flipped[head + 100] ^= 1;
  await assert.rejects(open(flipped), failsWith("TAMPERED"));
  await assert.rejects(open(sealed.subarray(0, head + 2 * chunk)), failsWith("TRUNCATED"));
  await assert.rejects(open(sealed.subarray(0, head)), failsWith("TRUNCATED"));
  await assert.rejects(open(sealed.subarray(0, 12)), failsWith("NOT_A_BACKUP"));
  await assert.rejects(open(Buffer.concat([sealed, Buffer.from("more")])), failsWith("TAMPERED"));
  const swapped = Buffer.concat([
    sealed.subarray(0, head),
    sealed.subarray(head + chunk, head + 2 * chunk),
    sealed.subarray(head, head + chunk),
    sealed.subarray(head + 2 * chunk),
  ]);
  await assert.rejects(open(swapped), failsWith("TAMPERED"));
  await assert.rejects(open(Buffer.alloc(200, 1)), failsWith("NOT_A_BACKUP"));
  await assert.rejects(collect(decryptBackup("sign-ins", [sealed])), failsWith("NOT_A_BACKUP"));
  const newer = Buffer.from(sealed);
  newer[8] = 9;
  await assert.rejects(open(newer), failsWith("UNSUPPORTED_VERSION"));
});

test("a backup made with a previous APP_SECRET opens only while that secret is configured", async () => {
  const { env } = await import("@/lib/env");
  const { hkdfSync, createCipheriv } = await import("node:crypto");
  const key = subkeyOf(OLD_APP_SECRET, "backup");
  const salt = randomBytes(16);
  const header = Buffer.concat([Buffer.from("LLMHUBBK"), Buffer.from([1, 1]), backupKeyId(key), salt]);
  const cipher = createCipheriv(
    "aes-256-gcm",
    Buffer.from(hkdfSync("sha256", key, salt, "llmhub-backup-file", 32)),
    Buffer.from([...Array(11).fill(0), 1]),
  );
  cipher.setAAD(header);
  const sealed = Buffer.concat([header, cipher.update("dump"), cipher.final(), cipher.getAuthTag()]);
  assert.deepEqual(env.APP_SECRET_PREVIOUS, []);
  await assert.rejects(collect(decryptBackup("database", [sealed])), failsWith("WRONG_KEY"));
  await withPreviousSecret(OLD_APP_SECRET, async () => {
    assert.equal((await collect(decryptBackup("database", [sealed]))).toString(), "dump");
    assert.deepEqual(ownKeyIds()[1], backupKeyId(key).toString("hex"));
  });
});

test("backup names carry the time and the key and reject anything else", () => {
  const name = backupName("database", new Date("2026-12-22T03:15:00.000Z"));
  assert.match(name, /^llmhub-20261222T031500Z-[0-9a-f]{16}\.backup$/);
  assert.deepEqual(parseBackupName(name), { name, kind: "database", createdAt: "2026-12-22T03:15:00.000Z", keyId: ownKeyIds()[0] });
  assert.equal(parseBackupName(backupName("sign-ins", NOW))?.kind, "sign-ins");
  for (const other of ["notes.txt", `${name}.part`, name.replace("20261222", "20261399")]) assert.equal(parseBackupName(other), null);
});

test("pg_dump gets the connection only through its environment", () => {
  const url = new URL("postgresql://db.example:6432/hub%20db?sslmode=no-verify&schema=public");
  url.username = "hub";
  url.password = "p%40ss%2Fword";
  const env = connectionEnv(url.toString());
  assert.deepEqual(
    [env.PGHOST, env.PGPORT, env.PGUSER, env.PGPASSWORD, env.PGDATABASE, env.PGSSLMODE],
    ["db.example", "6432", "hub", "p@ss/word", "hub db", "require"],
  );
  assert.ok(!Object.keys(env).some((name) => name.startsWith("APP_") || name === "DATABASE_URL"));
  assert.equal(databaseName(withDatabase(url.toString(), "other_db")), "other_db");
  assert.ok(!dumpArguments(true).some((arg) => arg.includes("exclude")));
  assert.ok(dumpArguments(false).includes('--exclude-table-data-and-children=public."RequestLogContent"'));
});

test("a backup is due after its interval and retried sooner after a failure", () => {
  const settings = { ...DEFAULT_BACKUPS, enabled: true, interval_hours: 24 };
  assert.equal(backupDue(state(), settings, NOW), true);
  const recent = state({ lastSuccess: success(new Date(NOW.getTime() - 23 * HOUR)) });
  assert.equal(backupDue(recent, settings, NOW), false);
  assert.equal(nextBackupAt(recent, settings), NOW.getTime() + HOUR);
  assert.equal(backupDue(state({ lastSuccess: success(new Date(NOW.getTime() - 24 * HOUR + 60_000)) }), settings, NOW), true);
  const failed = state({ failures: 2, lastFailure: { at: new Date(NOW.getTime() - 10 * 60_000).toISOString(), code: "DENIED" } });
  assert.equal(backupDue(failed, settings, NOW), false);
  assert.equal(backupDue(failed, settings, new Date(NOW.getTime() + 5 * 60_000)), true);
});

test("health and alerts tell failing, overdue, and healthy backups apart", () => {
  const settings = { ...DEFAULT_BACKUPS, enabled: true, interval_hours: 6 };
  const fresh = state({ lastSuccess: success(new Date(NOW.getTime() - HOUR)) });
  const old = state({ lastSuccess: success(new Date(NOW.getTime() - 14 * HOUR)) });
  const failing = state({ failures: 3, lastFailure: { at: NOW.toISOString(), code: "NO_BUCKET" } });
  assert.equal(backupHealth(state({ watchedSince: NOW.toISOString() }), settings, NOW), "waiting");
  assert.equal(backupHealth(fresh, settings, NOW), "healthy");
  assert.equal(backupHealth(old, settings, NOW), "overdue");
  assert.equal(backupHealth(failing, settings, NOW), "failing");
  assert.equal(backupHealth(fresh, { ...settings, enabled: false }, NOW), "off");
  assert.equal(alertDue(fresh, settings, NOW), false);
  assert.equal(alertDue({ ...failing, failures: 2 }, settings, NOW), false);
  assert.equal(alertDue(failing, settings, NOW), true);
  assert.equal(alertDue(old, settings, NOW), true);
  assert.equal(alertDue({ ...failing, alertedAt: new Date(NOW.getTime() - HOUR).toISOString() }, settings, NOW), false);
});

test("retention never deletes the newest backup or another hub's files", () => {
  const own = ownKeyIds();
  const object = (kind: BackupObject["kind"], daysAgo: number, keyId = own[0]): BackupObject => {
    const createdAt = new Date(NOW.getTime() - daysAgo * 24 * HOUR).toISOString();
    return { name: `${kind}-${daysAgo}-${keyId}`, kind, createdAt, keyId, bytes: 1 };
  };
  const names = (objects: BackupObject[]) => expiredBackups(objects, own, 30, NOW).map((item) => item.name);
  assert.deepEqual(names([object("database", 90)]), []);
  assert.deepEqual(names([object("database", 31), object("database", 1), object("database", 40), object("database", 60, "f".repeat(16))]), [
    `database-31-${own[0]}`,
    `database-40-${own[0]}`,
  ]);
  assert.deepEqual(names([0, 1, 2, 3, 4].map((day) => object("sign-ins", day))), [`sign-ins-3-${own[0]}`, `sign-ins-4-${own[0]}`]);
});

test("the stored secret key follows its access key and target only", () => {
  const previous = normalizeBackups({
    enabled: true,
    storage: { bucket: "one", endpoint: "https://s3.example.com" },
    access_key_id: "id",
    secret_access_key: "secret",
  });
  const input = { ...previous, secret_access_key: "" };
  assert.equal(nextBackupSettings({ ...input, retention_days: 7 }, previous).secret_access_key, "secret");
  assert.equal(nextBackupSettings({ ...input, access_key_id: "other" }, previous).secret_access_key, "");
  assert.equal(
    nextBackupSettings({ ...input, storage: { ...input.storage, endpoint: "https://evil.example" } }, previous).secret_access_key,
    "",
  );
  assert.equal(nextBackupSettings({ ...input, secret_access_key: "new" }, previous).secret_access_key, "new");
});

test("unusable stored backup settings fall back to safe values", () => {
  const settings = normalizeBackups({ interval_hours: 5, retention_days: 0, storage: { preset: "x", addressing: "y" } });
  assert.deepEqual([settings.enabled, settings.interval_hours, settings.retention_days, settings.include_content], [false, 24, 1, false]);
  assert.equal(settings.storage.prefix, "llmhub-backups");
});

test("the command line accepts its commands and refuses the rest", () => {
  assert.equal(parseCommand([]), null);
  assert.equal(parseCommand(["destroy"]), null);
  assert.equal(parseCommand(["list", "--help"]), null);
  assert.throws(() => parseCommand(["restore", "--force"]));
  assert.deepEqual(parseCommand(["restore"]), { command: "restore", name: "latest", into: "", yes: false, storage: null });
  assert.deepEqual(parseCommand(["verify", "a.backup", "--bucket", "b", "--region", "eu"])?.storage, {
    bucket: "b",
    endpoint: "",
    region: "eu",
    prefix: "",
    addressing: "",
  });
});
