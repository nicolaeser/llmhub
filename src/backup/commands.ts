import "server-only";

import { createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { assertReplaceable, DatabaseInUseError, restoreDatabase } from "@/lib/backup/database";
import { BackupError } from "@/lib/backup/errors";
import { decryptBackup } from "@/lib/backup/format";
import { checkDump, databaseName } from "@/lib/backup/postgres";
import { DEFAULT_BACKUPS, normalizeBackupStorage } from "@/lib/backup/settings";
import { restoreSignIns } from "@/lib/backup/sign-ins";
import { backupRuntime, listBackups, ownKeyIds, readBackupObject } from "@/lib/backup/storage";
import { env } from "@/lib/env";
import type { BackupObject, StorageFlags } from "@/types/backup";
import type { S3Runtime } from "@/types/s3";
import type { BackupCommand } from "./arguments";
import { ask, askHidden, interactive } from "./prompt";

export class CommandError extends Error {}

const say = (line: string) => process.stdout.write(`${line}\n`);

const megabytes = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)} MB`;

async function flagRuntime(flags: StorageFlags): Promise<S3Runtime | null> {
  const asking = interactive();
  const accessKeyId = asking ? await ask("Access key ID: ") : (env.S3_ACCESS_KEY_ID ?? "");
  const secretAccessKey = asking ? await askHidden("Secret access key: ") : (env.S3_SECRET_ACCESS_KEY ?? "");
  return backupRuntime({ storage: normalizeBackupStorage(flags), access_key_id: accessKeyId, secret_access_key: secretAccessKey });
}

async function storedRuntime(): Promise<S3Runtime | null> {
  try {
    const [{ getEnterprise }, { closeConnections }] = await Promise.all([import("@/lib/settings/enterprise"), import("@/lib/db/prisma")]);
    const settings = (await getEnterprise()).backups ?? DEFAULT_BACKUPS;
    await closeConnections();
    return backupRuntime(settings);
  } catch {
    throw new CommandError("The settings in the database cannot be read. Name the storage with --bucket, --endpoint, --region and --prefix.");
  }
}

async function runtimeOf(command: BackupCommand): Promise<S3Runtime> {
  const runtime = command.storage ? await flagRuntime(command.storage) : await storedRuntime();
  if (!runtime) throw new CommandError("No backup storage is set up. Use Settings > Backups or name it with --bucket.");
  return runtime;
}

async function chosen(runtime: S3Runtime, name: string): Promise<BackupObject> {
  const databases = (await listBackups(runtime)).filter((object) => object.kind === "database");
  const found = name === "latest" ? databases[0] : databases.find((object) => object.name === name);
  if (!found) throw new CommandError(name === "latest" ? "The storage holds no database backup." : `There is no backup named ${name}.`);
  return found;
}

async function withDump<T>(runtime: S3Runtime, object: BackupObject, work: (file: string) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(path.join(tmpdir(), "llmhub-backup-"));
  const file = path.join(folder, "database.dump");
  try {
    say(`Downloading ${object.name} (${megabytes(object.bytes)}).`);
    await pipeline(decryptBackup("database", readBackupObject(runtime, object.name)), createWriteStream(file, { mode: 0o600 }));
    await checkDump(file);
    say(`The backup is complete and readable (${megabytes((await stat(file)).size)}).`);
    return await work(file);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function create(): Promise<void> {
  const { runBackupTick } = await import("@/lib/backup/runner");
  const tick = await runBackupTick("cli");
  if (tick.skipped === "storage") throw new CommandError("No backup storage is set up. Use Settings > Backups.");
  if (tick.skipped === "busy") throw new CommandError("Another backup is running.");
  if (tick.failed) throw new BackupError(tick.failed);
  say(`Created ${tick.created}.`);
}

async function list(command: BackupCommand): Promise<void> {
  const objects = await listBackups(await runtimeOf(command));
  const [current, ...previous] = ownKeyIds();
  if (!objects.length) say("The storage holds no backups.");
  for (const object of objects) {
    const key = object.keyId === current ? "" : previous.includes(object.keyId) ? "  previous APP_SECRET" : "  unknown APP_SECRET";
    say(`${object.name}  ${megabytes(object.bytes)}${key}`);
  }
}

async function verify(command: BackupCommand): Promise<void> {
  const runtime = await runtimeOf(command);
  await withDump(runtime, await chosen(runtime, command.name), async () => undefined);
}

async function confirmed(command: BackupCommand, object: BackupObject): Promise<void> {
  if (command.yes || command.into) return;
  if (!interactive()) throw new CommandError("Add --yes to replace the database without a terminal.");
  const database = databaseName(env.DATABASE_URL);
  say(`This replaces the database "${database}" with the state of ${object.createdAt}.`);
  if ((await ask("Type the database name to continue: ")) !== database) throw new CommandError("Nothing was changed.");
}

async function restore(command: BackupCommand): Promise<void> {
  const runtime = await runtimeOf(command);
  const object = await chosen(runtime, command.name);
  if (!command.into) await assertReplaceable(env.DATABASE_URL);
  await confirmed(command, object);
  const target = command.into ? { mode: "into" as const, database: command.into } : { mode: "replace" as const };
  const outcome = await withDump(runtime, object, (file) => restoreDatabase(file, env.DATABASE_URL, target));
  say(`Restored ${object.name} into the database "${outcome.database}". Everyone has to sign in again.`);
  if (command.into) return;
  if (outcome.kept) say(`The previous database is kept as "${outcome.kept}". Drop it once everything works.`);
  const restored = await restoreSignIns(runtime);
  if (restored) say(`Restored ${restored} newer subscription sign-ins; the hub takes them over when it starts.`);
  say("Start the hub again with: docker compose up -d");
}

export function messageOf(err: unknown): string {
  if (err instanceof DatabaseInUseError) {
    return `The database is in use by ${err.connections} connection(s). Stop the hub first: docker compose stop && docker compose up -d --wait postgres`;
  }
  if (err instanceof BackupError && err.code === "WRONG_KEY") {
    return "The backup was made with another APP_SECRET. Add that secret to APP_SECRET_PREVIOUS and try again.";
  }
  const message = err instanceof Error ? err.message : String(err);
  if (message === "TARGET_EXISTS") return "A database with that name already exists. Choose another name for --into.";
  if (message === "TARGET_IS_LIVE") return "--into needs the name of a new database, not the current one.";
  return message;
}

export async function runCommand(command: BackupCommand): Promise<void> {
  if (command.command === "create") return create();
  if (command.command === "list") return list(command);
  if (command.command === "verify") return verify(command);
  return restore(command);
}
