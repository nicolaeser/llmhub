import pg from "pg";
import { validateSeedTarget } from "./seed-dev.mjs";

validateSeedTarget(process.env, process.argv.slice(2));

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  await client.query("DROP SCHEMA IF EXISTS prisma CASCADE");
  await client.query("DROP SCHEMA IF EXISTS prisma_contract CASCADE");
  await client.query("DROP SCHEMA IF EXISTS public CASCADE");
  await client.query("CREATE SCHEMA public");
} finally {
  await client.end();
}
