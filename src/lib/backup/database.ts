import "server-only";

import { Client } from "pg";
import { BACKUP_LEASE } from "@/lib/backup/options";
import { databaseName, loadDump, withDatabase } from "@/lib/backup/postgres";
import type { RestoreOutcome, RestoreTarget } from "@/types/backup";

const MAINTENANCE_DATABASE = "postgres";
const IDENTIFIER_MAX = 63;

export class DatabaseInUseError extends Error {
  constructor(readonly connections: number) {
    super("DATABASE_IN_USE");
    this.name = "DatabaseInUseError";
  }
}

function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

async function withClient<T>(databaseUrl: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

async function databaseExists(client: Client, name: string): Promise<boolean> {
  return (await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rows.length > 0;
}

async function connections(client: Client, name: string): Promise<number> {
  const result = await client.query<{ open: number }>(
    "SELECT count(*)::int AS open FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid() AND backend_type = 'client backend'",
    [name],
  );
  return result.rows[0]?.open ?? 0;
}

function tableCount(databaseUrl: string): Promise<number> {
  return withClient(databaseUrl, async (client) => {
    const result = await client.query<{ tables: number }>(
      "SELECT count(*)::int AS tables FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')",
    );
    return result.rows[0]?.tables ?? 0;
  });
}

function prepareRestored(databaseUrl: string): Promise<number> {
  return withClient(databaseUrl, async (client) => {
    const ended = await client.query('DELETE FROM public."Session"');
    await client.query('DELETE FROM public."LoginChallenge"');
    await client.query('DELETE FROM public."Setting" WHERE key = $1', [BACKUP_LEASE]);
    return ended.rowCount ?? 0;
  });
}

function sideName(database: string, purpose: "restore" | "before", stamp: string): string {
  const suffix = `_${purpose}_${stamp}`;
  return `${database.slice(0, IDENTIFIER_MAX - suffix.length)}${suffix}`;
}

export async function assertReplaceable(databaseUrl: string): Promise<void> {
  const database = databaseName(databaseUrl);
  await withClient(withDatabase(databaseUrl, MAINTENANCE_DATABASE), async (admin) => {
    const open = await connections(admin, database);
    if (open > 0) throw new DatabaseInUseError(open);
  });
}

async function swap(databaseUrl: string, restored: string, kept: string): Promise<boolean> {
  const database = databaseName(databaseUrl);
  return withClient(withDatabase(databaseUrl, MAINTENANCE_DATABASE), async (admin) => {
    const replaced = await databaseExists(admin, database);
    if (replaced) {
      const open = await connections(admin, database);
      if (open > 0) throw new DatabaseInUseError(open);
      await admin.query(`ALTER DATABASE ${quoted(database)} RENAME TO ${quoted(kept)}`);
    }
    try {
      await admin.query(`ALTER DATABASE ${quoted(restored)} RENAME TO ${quoted(database)}`);
    } catch (err) {
      if (replaced) await admin.query(`ALTER DATABASE ${quoted(kept)} RENAME TO ${quoted(database)}`);
      throw err;
    }
    return replaced;
  });
}

export function dropDatabase(databaseUrl: string, name: string): Promise<void> {
  return withClient(withDatabase(databaseUrl, MAINTENANCE_DATABASE), async (admin) => {
    await admin.query(`DROP DATABASE IF EXISTS ${quoted(name)}`);
  });
}

async function removeIfEmpty(databaseUrl: string, name: string): Promise<boolean> {
  try {
    if ((await tableCount(withDatabase(databaseUrl, name))) > 0) return false;
    await dropDatabase(databaseUrl, name);
    return true;
  } catch {
    return false;
  }
}

export async function restoreDatabase(file: string, databaseUrl: string, target: RestoreTarget, now = new Date()): Promise<RestoreOutcome> {
  const stamp = now
    .toISOString()
    .replace(/[-:]|\.\d{3}Z/g, "")
    .toLowerCase();
  const database = databaseName(databaseUrl);
  const created = target.mode === "into" ? target.database : sideName(database, "restore", stamp);
  if (created === database) throw new Error("TARGET_IS_LIVE");
  if (target.mode === "replace") await assertReplaceable(databaseUrl);
  await withClient(withDatabase(databaseUrl, MAINTENANCE_DATABASE), async (admin) => {
    if (await databaseExists(admin, created)) throw new Error("TARGET_EXISTS");
    await admin.query(`CREATE DATABASE ${quoted(created)}`);
  });
  try {
    await loadDump(file, withDatabase(databaseUrl, created));
    const signedOut = await prepareRestored(withDatabase(databaseUrl, created));
    if (target.mode === "into") return { database: created, kept: "", signedOut };
    const kept = sideName(database, "before", stamp);
    const replaced = await swap(databaseUrl, created, kept);
    const removed = replaced && (await removeIfEmpty(databaseUrl, kept));
    return { database, kept: replaced && !removed ? kept : "", signedOut };
  } catch (err) {
    await dropDatabase(databaseUrl, created).catch(() => undefined);
    throw err;
  }
}
