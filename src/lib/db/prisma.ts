import "server-only";
import { Pool } from "pg";
import postgres, { IsolationLevel } from "@prisma/orm-postgres/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";
import type { Contract } from "@/generated/prisma/contract";
import contractJson from "@/generated/prisma/contract.json";
import { env } from "@/lib/env";
import { SequentialClient } from "@/lib/db/sequential-client";

function createDatabase(pool: Pool) {
  return postgres({ contract: contractFromJson<Contract>(contractJson), pg: pool });
}

export type Db = ReturnType<typeof createDatabase>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type Queryable = Db | Tx;

const globalForDb = globalThis as unknown as {
  db?: Db;
  pool?: Pool;
};

const pool =
  globalForDb.pool ??
  new Pool({
    connectionString: env.DATABASE_URL,
    max: 10,
    Client: SequentialClient,
  });

const db = globalForDb.db ?? createDatabase(pool);

if (process.env.NODE_ENV !== "production") {
  globalForDb.db = db;
  globalForDb.pool = pool;
}

export async function closeConnections(): Promise<void> {
  await db.close();
  if (!pool.ended) await pool.end();
}

export const SERIALIZABLE = { isolationLevel: IsolationLevel.Serializable } as const;
export const REPEATABLE_READ = { isolationLevel: IsolationLevel.RepeatableRead } as const;
export { IsolationLevel };
export default db;
