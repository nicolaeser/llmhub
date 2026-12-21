import { runPrisma, runPrismaOrm, validateMigrationEnv } from "./prisma-runner.mjs";
import { recoverCompatibility } from "./recover-compatibility.mjs";
import { checkMcpAccess, McpAccessRefused, preflightBusy, preflightRetryable } from "./mcp-access-preflight.mjs";
export { runPrisma, runPrismaOrm, validateMigrationEnv } from "./prisma-runner.mjs";
import path from "node:path";
import { clearInterval, setInterval } from "node:timers";
import { pathToFileURL } from "node:url";
import pg from "pg";

export const LEGACY_BASELINE = "20261202T1504_baseline";
export const RELEASE_CANDIDATE_SIGNATURES = new Map([
  ["9da3fe52243c6228d18f3c8be4a6dc5b796d44e9ed7b2963ed810486d89808aa", "20261202T1504_baseline"],
  ["1faf91aaaf6334e8220dff47daba46271666406888a747a57d1e9148940accb1", "20261202T1505_identity_providers"],
  ["43b1f0ce29223733c6d614b00257ab2105e49437d606548d9038c326dc32ff6c", "20261202T1505_mcp_installation_login"],
  ["bbdce26447d0cd5c926b024ebf8647e17c77cae873504172c23b5782297538a0", "20261204T1634_connect_privacy_flags"],
  ["6aa1e33c5b27e9bc24880f3913843230522ec931c8c340a55679cb989f32fa72", "20261204T1738_mobile_app"],
  ["00fdc137457c9e02377630e95e577d07aadb5dbb4293570c8d91b546746ece35", "20261207T0811_model_names_and_subscription_direct"],
  ["716a29e26100c28f462ae8e38f9d19142bd8009f642d80960e825df96e3e251e", "20261207T1020_setup_tickets_and_mcp_personal_credentials"],
]);
export const BOOT_MIGRATION_LOCK = 72707370;
const DATABASE_CONNECT_ATTEMPTS = 10;
const DATABASE_CONNECT_DELAY_MS = 3_000;
const RETRYABLE = /\bP(?:1001|1002|1017)\b/;
const RETRYABLE_CONNECTION = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN", "57P03"]);
const CONCURRENT_SCHEMA_CREATION = [/\bP2002\b[^\n]*`nspname`/, /Schema engine error:\s*ERROR: schema "[^"\n]+" already exists/];

function concurrentSchemaCreation(output) {
  return !/\bP3018\b/.test(output) && CONCURRENT_SCHEMA_CREATION.some((pattern) => pattern.test(output));
}

export function migrationFailureHelp(output) {
  if (/\bP3005\b/.test(output)) {
    return "The database is not empty and has no migration history. No automatic baseline is performed. Back it up, verify its schema and migration history, then follow the README adoption procedure before restarting.";
  }
  if (/\bP3009\b|\bP3018\b/.test(output)) {
    return "A migration failed. Startup can retry only the verified, fully rolled-back 20261115145000_prisma_compatibility migration. Other failures require investigation: stop the app and updater, back up the database, and follow the README recovery procedure before using Prisma migrate resolve. The web server will not start before migrate deploy succeeds.";
  }
  return "Database migrations failed; the web server cannot start.";
}

export function databaseSchemaProblem(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "DATABASE_URL is not a valid PostgreSQL URL.";
  }
  const schema = parsed.searchParams.get("schema");
  if (schema && schema !== "public") {
    return `DATABASE_URL selects the PostgreSQL schema "${schema}". LLM Hub keeps its tables in the public schema; remove the schema parameter.`;
  }
  return null;
}

function connectionRetryable(error) {
  return Boolean(error && typeof error === "object" && "code" in error && RETRYABLE_CONNECTION.has(String(error.code)));
}

export async function openDatabase(env) {
  const client = new pg.Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  return {
    async lock() {
      await client.query("SELECT pg_advisory_lock($1)", [BOOT_MIGRATION_LOCK]);
    },
    async state() {
      const { rows } = await client.query(`SELECT
        to_regclass('public."_prisma_migrations"') IS NOT NULL AS legacy,
        to_regclass('prisma.signatures') IS NOT NULL AS signed,
        to_regclass('prisma_contract.marker') IS NOT NULL AS candidate,
        EXISTS (
          SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S') AND c.relname <> '_prisma_migrations'
        ) AS occupied`);
      const [state] = rows;
      const table = state.signed ? "prisma.signatures" : state.candidate ? "prisma_contract.marker" : null;
      const signature = table ? ((await client.query(`SELECT core_hash FROM ${table} WHERE space = 'app'`)).rows[0]?.core_hash ?? null) : null;
      return { legacy: state.legacy, occupied: state.occupied, signature };
    },
    async close() {
      await client.end();
    },
  };
}

async function connect({ env, open, wait, write, attempts, delayMs }) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await open(env);
    } catch (error) {
      if (!connectionRetryable(error) || attempt >= attempts) throw error;
      write(`[migrate] database not ready, retrying (${attempt}/${attempts})`);
      await wait(delayMs);
    }
  }
}

function resultEnvelope(output) {
  const lines = output.split("\n").filter((line) => line.startsWith("{"));
  for (const line of lines.reverse()) {
    try {
      const parsed = JSON.parse(line);
      if (parsed.kind === "result") return parsed.envelope;
    } catch {
      continue;
    }
  }
  return null;
}

async function deployLegacy({ env, run, wait, write, attempts, delayMs, onStatus, recover, preflight }) {
  let schemaChanged = "unknown";
  let recoveryAttempted = false;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (preflight) {
      try {
        await preflight({ env });
      } catch (error) {
        if (error instanceof McpAccessRefused) throw error;
        if (preflightRetryable(error) && attempt < attempts) {
          write(
            preflightBusy(error)
              ? `[migrate] another start is migrating the database, retrying (${attempt}/${attempts})`
              : `[migrate] database not ready, retrying (${attempt}/${attempts})`,
          );
          await wait(delayMs);
          continue;
        }
        throw new Error(
          `The MCP access check before migrating failed (${error?.code ?? "unknown"}). Nothing was migrated; the web server cannot start.`,
          { cause: error },
        );
      }
    }
    let streamed = false;
    let outputTail = "";
    const heartbeat = setInterval(
      () => write("[migrate] Still running. Large content copies can take time; keep PostgreSQL running and automatic updates paused."),
      30_000,
    );
    heartbeat.unref();
    let result;
    try {
      result = await run(["migrate", "deploy"], env, (chunk) => {
        streamed = true;
        outputTail = (outputTail + chunk).slice(-4096);
        if (/Applying migration\b|The following migration\(s\) have been applied/.test(outputTail) && schemaChanged !== true) {
          schemaChanged = true;
          onStatus({ schemaChanged });
        }
        write(chunk.trimEnd());
      });
    } finally {
      clearInterval(heartbeat);
    }
    if (!streamed && result.output) write(result.output.trimEnd());
    if (/Applying migration\b|The following migration\(s\) have been applied/.test(result.output)) schemaChanged = true;
    else if (result.code === 0 && /No pending migrations to apply\./.test(result.output) && schemaChanged !== true && attempt === 1)
      schemaChanged = false;
    onStatus({ schemaChanged });
    if (result.code === 0) return { schemaChanged };
    if (/\bP3009\b/.test(result.output) && recover && !recoveryAttempted && attempt < attempts) {
      recoveryAttempted = true;
      write("[migrate] Checking whether the published transactional compatibility migration can be safely retried.");
      await recover({ env, write, automatic: true });
      await wait(delayMs);
      continue;
    }
    if (concurrentSchemaCreation(result.output) && attempt < attempts) {
      write(`[migrate] another start created the database schema at the same time, retrying (${attempt}/${attempts})`);
      await wait(delayMs);
      continue;
    }
    if (RETRYABLE.test(result.output) && attempt < attempts) {
      write(`[migrate] database not ready, retrying (${attempt}/${attempts})`);
      await wait(delayMs);
      continue;
    }
    throw new Error(migrationFailureHelp(result.output));
  }
  throw new Error("Database migration attempts exhausted");
}

async function runOrmStep(runOrm, args, env, write) {
  const result = await runOrm([...args, "--json"], env, () => {});
  const envelope = resultEnvelope(result.output);
  const summary = envelope?.result?.summary ?? envelope?.summary;
  if (summary) write(`[migrate] ${summary}`);
  if (result.code !== 0) {
    write(result.output.trimEnd());
    return { ok: false, envelope };
  }
  return { ok: true, envelope };
}

export async function migrateDatabase({
  env = process.env,
  run = runPrisma,
  runOrm = runPrismaOrm,
  open = openDatabase,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  write = (message) => console.log(message),
  attempts = DATABASE_CONNECT_ATTEMPTS,
  delayMs = DATABASE_CONNECT_DELAY_MS,
  onStatus = (status) => {
    void status;
  },
  recover = run === runPrisma ? recoverCompatibility : null,
  preflight = run === runPrisma ? checkMcpAccess : null,
} = {}) {
  validateMigrationEnv(env);
  const schemaProblem = databaseSchemaProblem(env.DATABASE_URL);
  if (schemaProblem) throw new Error(schemaProblem);
  const database = await connect({ env, open, wait, write, attempts, delayMs });
  try {
    await database.lock();
    const state = await database.state();
    let schemaChanged = false;
    const candidateMigration = state.signature ? RELEASE_CANDIDATE_SIGNATURES.get(state.signature) : undefined;
    if (candidateMigration) {
      write(`[migrate] Signing the database again for this Prisma release at ${candidateMigration}.`);
      schemaChanged = true;
      onStatus({ schemaChanged });
      const signed = await runOrmStep(runOrm, ["db", "sign", "--contract", candidateMigration, "--no-advance-ref"], env, write);
      if (!signed.ok) {
        throw new Error(
          "The database does not match the schema its previous release recorded, so it was not signed for this Prisma release. No LLM Hub table was changed. Back it up and compare it with the published schema before restarting.",
        );
      }
    }
    if (!state.signature) {
      if (state.legacy) {
        write("[migrate] Completing the Prisma 7 migration history before handing the database to Prisma 8.");
        const legacy = await deployLegacy({ env, run, wait, write, attempts, delayMs, onStatus, recover, preflight });
        schemaChanged = legacy.schemaChanged;
        const signed = await runOrmStep(runOrm, ["db", "sign", "--contract", LEGACY_BASELINE, "--no-advance-ref"], env, write);
        if (!signed.ok) {
          throw new Error(
            "The database does not match the schema of the published Prisma 7 migrations, so it was not handed to Prisma 8. Nothing was changed. Back it up and compare it with the published schema before restarting.",
          );
        }
        write("[migrate] Signed the database with the Prisma 8 baseline.");
      } else if (state.occupied) {
        throw new Error(migrationFailureHelp("P3005"));
      }
    }
    const migrated = await runOrmStep(runOrm, ["db", "migrate", "--no-advance-ref"], env, write);
    if (!migrated.ok) {
      throw new Error(
        "Applying the Prisma 8 migrations failed and was rolled back; the web server cannot start. Back up the database and inspect the output above before restarting.",
      );
    }
    const applied = migrated.envelope?.result?.migrationsApplied;
    if (applied === undefined && schemaChanged !== true) schemaChanged = "unknown";
    else if (applied > 0) schemaChanged = true;
    onStatus({ schemaChanged });
    return { schemaChanged };
  } finally {
    await database.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  migrateDatabase({ onStatus: (status) => process.send?.({ type: "migration_status", ...status }) }).catch((error) => {
    console.error(`[migrate] ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  });
}
