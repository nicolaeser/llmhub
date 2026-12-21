import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, onTestFinished } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { COMPATIBILITY_MIGRATION, CONTENT_SIZE_MIGRATION, LEGACY_MIGRATIONS } from "../support/migration-history";
import { assertDisposableDatabaseUrl, TEST_APP_SECRET } from "../support/service-env";
import { PRISMA_MIGRATION_LOCK } from "../../../scripts/recover-compatibility.mjs";
import { BOOT_MIGRATION_LOCK } from "../../../scripts/migrate-deploy.mjs";
import { MCP_LEGACY_DROP_MIGRATION } from "../../../scripts/mcp-access-preflight.mjs";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));
const migrations = path.join(root, "prisma/migrations");
const legacy = Object.keys(LEGACY_MIGRATIONS).sort();
const cli = path.join(root, "node_modules/@prisma/prisma7/build/prisma7.js");
const ormCli = path.join(root, "node_modules/prisma/dist/prisma.js");
const legacyConfig = path.join(root, "prisma7.config.ts");
const contract = JSON.parse(readFileSync(path.join(root, "src/generated/prisma/contract.json"), "utf8")) as {
  storage: { storageHash: string };
  profileHash: string;
};
const bridgePath = path.join(migrations, COMPATIBILITY_MIGRATION, "migration.sql");
const timeout = 1_200_000;
const identifier = (value: string) => `"${value.replaceAll('"', '""')}"`;

type Database = { name: string; url: string; schema: string };

async function harness() {
  const base = assertDisposableDatabaseUrl(process.env, "migration tests");
  const admin = new pg.Client({ connectionString: base.toString() });
  await admin.connect();
  const prefix = `llmhub_upgrade_${randomBytes(6).toString("hex")}`;
  const databases = new Set<string>();
  const temporary = await mkdtemp(path.join(os.tmpdir(), "llmhub-migration-"));
  const reader = `${prefix}_reader`;
  await admin.query(`CREATE ROLE ${identifier(reader)}`);
  onTestFinished(async () => {
    for (const name of databases) await admin.query(`DROP DATABASE ${identifier(name)} WITH (FORCE)`);
    await admin.query(`DROP ROLE ${identifier(reader)}`);
    await admin.end();
    await rm(temporary, { recursive: true, force: true });
  });
  let counter = 0;
  async function create(template?: Database, schema = "public"): Promise<Database> {
    const name = `${prefix}_${counter++}_dev`;
    await admin.query(`CREATE DATABASE ${identifier(name)}${template ? ` TEMPLATE ${identifier(template.name)}` : ""}`);
    databases.add(name);
    const url = new URL(base);
    url.pathname = `/${name}`;
    url.search = "";
    if (schema !== "public") url.searchParams.set("schema", schema);
    return { name, url: url.toString(), schema };
  }
  async function drop(database: Database) {
    assert.ok(databases.has(database.name));
    await admin.query(`DROP DATABASE ${identifier(database.name)} WITH (FORCE)`);
    databases.delete(database.name);
  }
  async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(database: Database, sql: string, values: unknown[] = []) {
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    try {
      await client.query(`SET search_path TO ${identifier(database.schema)}`);
      return await client.query<T>(sql, values);
    } finally {
      await client.end();
    }
  }
  function environment(database: Database) {
    return { ...process.env, NODE_ENV: "development" as const, DATABASE_URL: database.url, APP_SECRET: TEST_APP_SECRET };
  }
  async function prisma(database: Database, args: string[], config = legacyConfig) {
    return execute(process.execPath, [cli, ...args, "--config", config], {
      cwd: root,
      env: environment(database),
      maxBuffer: 8 * 1024 ** 2,
    });
  }
  async function orm(database: Database, args: string[]) {
    return execute(process.execPath, [ormCli, ...args], {
      cwd: root,
      env: environment(database),
      maxBuffer: 8 * 1024 ** 2,
    });
  }
  async function boot(database: Database) {
    return execute(process.execPath, [path.join(root, "scripts/migrate-deploy.mjs")], {
      cwd: root,
      env: environment(database),
      maxBuffer: 8 * 1024 ** 2,
    });
  }
  async function recover(database: Database) {
    return execute(process.execPath, [path.join(root, "scripts/recover-compatibility.mjs")], {
      cwd: root,
      env: environment(database),
      maxBuffer: 8 * 1024 ** 2,
    });
  }
  async function config(names: string[], suffix: string) {
    const folder = path.join(temporary, suffix);
    const migrationPath = path.join(folder, "migrations");
    await mkdir(migrationPath, { recursive: true });
    await cp(path.join(migrations, "migration_lock.toml"), path.join(migrationPath, "migration_lock.toml"));
    for (const name of names) await cp(path.join(migrations, name), path.join(migrationPath, name), { recursive: true });
    const file = path.join(folder, "prisma.config.ts");
    await writeFile(
      file,
      `import { defineConfig } from ${JSON.stringify(path.join(root, "node_modules/@prisma/prisma7/config.js"))};\nexport default defineConfig({schema:${JSON.stringify(path.join(root, "prisma/schema"))},migrations:{path:${JSON.stringify(migrationPath)}},datasource:{url:process.env.DATABASE_URL}});\n`,
    );
    return { file, migrationPath };
  }
  return { create, drop, query, prisma, orm, boot, recover, config, reader };
}

type Harness = Awaited<ReturnType<typeof harness>>;

async function coreFixture(h: Harness, database: Database) {
  await h.query(
    database,
    `
    INSERT INTO "Role" ("id", "name", "permissions", "updatedAt") VALUES ('upgrade-role', 'Upgrade role', ARRAY['logs:read'], now());
    INSERT INTO "User" ("id", "username", "email", "password", "isOwner", "roleId", "updatedAt")
    VALUES ('upgrade-owner', 'upgrade-owner', 'upgrade@example.test', 'opaque-password-hash', true, 'upgrade-role', now());
    INSERT INTO "Session" ("id", "tokenHash", "userId", "secondFactor", "expiresAt")
    VALUES ('upgrade-session', 'opaque-session-hash', 'upgrade-owner', 'TOTP', '2100-01-01');
    INSERT INTO "Setting" ("key", "value") VALUES ('upgrade-marker', '{"preserve":true}');
    INSERT INTO "Organization" ("id", "alias", "spend") VALUES ('upgrade-company', 'Upgrade company', 12.345);
    INSERT INTO "VirtualKey" ("id", "hash", "prefix", "userId") VALUES ('upgrade-key', 'opaque-key-hash', 'test-key', 'upgrade-owner');
    INSERT INTO "ProviderConnection" ("id", "name", "kind", "apiKey", "updatedAt")
    VALUES ('upgrade-provider', 'Upgrade provider', 'openai', 'opaque-sealed-credential', now());
    INSERT INTO "RequestLog" ("id", "keyId", "userId", "cost", "createdAt")
    VALUES ('upgrade-old-log', 'upgrade-key', 'upgrade-owner', 0.123456789, '2020-01-01');
  `,
  );
}

async function contentFixture(h: Harness, database: Database) {
  await h.query(
    database,
    `
    INSERT INTO "RequestLogContent" ("logId", "request", "response", "truncated", "createdAt")
    VALUES ('upgrade-old-log', '{"text":"Grüße 🌍","nested":{"null":null,"array":[1,true]}}', NULL, true, '2020-01-01');
  `,
  );
}

async function partitionFixture(h: Harness, database: Database) {
  await h.query(
    database,
    `
    GRANT SELECT ON "RequestLogContent" TO ${identifier(h.reader)};
    GRANT UPDATE ("truncated") ON "RequestLogContent" TO ${identifier(h.reader)} WITH GRANT OPTION;
    CREATE TABLE "RequestLogContent_p21000101" PARTITION OF "RequestLogContent" FOR VALUES FROM ('2100-01-01') TO ('2100-01-02');
    INSERT INTO "RequestLog" ("id", "createdAt") VALUES ('upgrade-daily-log', '2100-01-01'), ('upgrade-default-log', '2100-02-01');
    INSERT INTO "RequestLogContent" ("logId", "request", "response", "createdAt") VALUES
      ('upgrade-daily-log', '{"source":"daily"}', 'null', '2100-01-01'),
      ('upgrade-default-log', NULL, '{"source":"default"}', '2100-02-01');
  `,
  );
}

async function snapshot(h: Harness, database: Database) {
  const core = await h.query(
    database,
    `SELECT
    (SELECT jsonb_agg(x) FROM (SELECT "id", "username", "email", "password", "isOwner", "roleId" FROM "User" ORDER BY "id") x) AS users,
    (SELECT jsonb_agg(x) FROM (SELECT "id", "tokenHash", "userId", "secondFactor", "expiresAt" FROM "Session" ORDER BY "id") x) AS sessions,
    (SELECT jsonb_agg(x) FROM (SELECT "id", "hash", "prefix" FROM "VirtualKey" ORDER BY "id") x) AS keys,
    (SELECT jsonb_agg(x) FROM (SELECT "id", "apiKey" FROM "ProviderConnection" ORDER BY "id") x) AS providers,
    (SELECT "value" FROM "Setting" WHERE "key" = 'upgrade-marker') AS settings,
    (SELECT "spend"::text FROM "Organization" WHERE "id" = 'upgrade-company') AS spend,
    (SELECT jsonb_agg(x) FROM (SELECT "id", "cost", "createdAt" FROM "RequestLog" ORDER BY "id") x) AS logs`,
  );
  const exists = await h.query(database, `SELECT to_regclass('"RequestLogContent"') AS relation`);
  const contents = exists.rows[0].relation
    ? (
        await h.query(
          database,
          `SELECT "logId", "createdAt", "request", "response",
    "request" IS NULL AS "requestSqlNull", "response" IS NULL AS "responseSqlNull", "truncated"
    FROM "RequestLogContent" ORDER BY "logId", "createdAt"`,
        )
      ).rows
    : null;
  return { core: core.rows[0], contents };
}

async function assertSigned(h: Harness, database: Database) {
  const signature = await h.query(database, `SELECT core_hash, profile_hash FROM prisma.signatures WHERE space = 'app'`);
  assert.equal(signature.rows[0]?.core_hash, contract.storage.storageHash);
  assert.equal(signature.rows[0]?.profile_hash, contract.profileHash);
  await h.orm(database, ["db", "verify", "--strict"]);
}

async function assertCurrent(h: Harness, database: Database) {
  assert.equal((await h.query(database, `SELECT relkind FROM pg_class WHERE oid = '"RequestLogContent"'::regclass`)).rows[0].relkind, "r");
  assert.equal(
    (await h.query(database, `SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent = '"RequestLogContent"'::regclass`)).rows[0].n,
    0,
  );
  assert.equal(
    (await h.query(database, `SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = '"PolicyOverride"'::regclass AND contype = 'c'`))
      .rows[0].n,
    0,
  );
  const history = await h.query(
    database,
    `SELECT migration_name, checksum FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`,
  );
  const folders = (await readdir(migrations, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(
    history.rows.map((row) => row.migration_name),
    folders,
  );
  for (const row of history.rows.filter((row) => row.migration_name in LEGACY_MIGRATIONS)) {
    assert.equal(row.checksum, LEGACY_MIGRATIONS[row.migration_name]);
  }
  await assertSigned(h, database);
}

function concurrencyLimit(limit: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (task: () => Promise<void>) => {
    while (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      await task();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

test("every published migration prefix upgrades without changing operators, credentials, settings, usage, or content", { timeout }, async () => {
  const h = await harness();
  const source = await h.create();
  const prefix = await h.config([], "prefix");
  const upgradeSlot = concurrencyLimit(3);
  const pending: Promise<void>[] = [];
  for (const name of legacy) {
    await cp(path.join(migrations, name), path.join(prefix.migrationPath, name), { recursive: true });
    await h.prisma(source, ["migrate", "deploy"], prefix.file);
    if (name === legacy[0]) await coreFixture(h, source);
    if (name === "20261006120000_request_log_content") await contentFixture(h, source);
    if (name === "20261111120000_request_content_partitions") await partitionFixture(h, source);
    const before = await snapshot(h, source);
    const upgraded = await h.create(source);
    pending.push(
      upgradeSlot(async () => {
        try {
          await h.boot(upgraded);
          await assertCurrent(h, upgraded);
          const after = await snapshot(h, upgraded);
          assert.deepEqual(after.core, before.core);
          assert.deepEqual(after.contents, before.contents ?? []);
          if (name >= "20261111120000_request_content_partitions") {
            const granted = await h.query(
              upgraded,
              `SELECT has_table_privilege($1, '"RequestLogContent"', 'SELECT') AS readable,
            has_column_privilege($1, '"RequestLogContent"', 'truncated', 'UPDATE WITH GRANT OPTION') AS writable`,
              [h.reader],
            );
            assert.deepEqual(granted.rows[0], { readable: true, writable: true });
          }
          await h.query(
            upgraded,
            `INSERT INTO "RequestLogContent" ("logId", "request", "createdAt")
          VALUES ('upgrade-old-log', '{"oldClient":true}', '2101-01-01')`,
          );
          assert.equal(
            (await h.query(upgraded, `SELECT "sizeBytes" FROM "RequestLogContent" WHERE "createdAt" = '2101-01-01'`)).rows[0].sizeBytes,
            null,
          );
        } catch (error) {
          throw new Error(`${name} did not upgrade cleanly`, { cause: error });
        } finally {
          await h.drop(upgraded);
        }
      }),
    );
  }
  const failures = (await Promise.allSettled(pending)).flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason] : []));
  if (failures.length) throw new AggregateError(failures, failures.map((failure) => failure.message).join("; "));
});

async function signatures(h: Harness, database: Database) {
  return (await h.query(database, `SELECT space, core_hash, profile_hash FROM prisma.signatures WHERE space <> '_prisma' ORDER BY space`)).rows;
}

async function catalog(h: Harness, database: Database) {
  const rows = (
    await h.query(
      database,
      `
    SELECT 'column' AS kind, table_name AS owner, column_name AS name,
      concat_ws(' ', udt_name, is_nullable, column_default) AS definition
    FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'
    UNION ALL SELECT 'index', tablename, indexname, indexdef FROM pg_indexes
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
    UNION ALL SELECT 'constraint', conrelid::regclass::text, conname, pg_get_constraintdef(oid) FROM pg_constraint
    WHERE connamespace = 'public'::regnamespace AND contype <> 'n' AND conrelid <> coalesce(to_regclass('"_prisma_migrations"'), 0)
    ORDER BY 1, 2, 3`,
    )
  ).rows as { kind: string; owner: string; name: string; definition: string }[];
  return rows.map((row) => ({
    ...row,
    definition: row.definition
      .replace(/ARRAY\[\]::text\[\]/g, "'{}'::text[]")
      .replace(/CURRENT_TIMESTAMP/g, "now()")
      .replace(/'(-?\d+)'::bigint/g, "$1")
      .replace(/(?<![\d.])0(?:\.0+)?(?:::numeric\(20,10\))?$/g, "0"),
  }));
}

test("fresh databases migrate concurrently from the Prisma 8 baseline and repeated starts change nothing", { timeout }, async () => {
  const h = await harness();
  const database = await h.create();
  await Promise.all([h.boot(database), h.boot(database)]);
  await assertSigned(h, database);
  assert.equal((await h.query(database, `SELECT to_regclass('"_prisma_migrations"') AS relation`)).rows[0].relation, null);
  const before = await signatures(h, database);
  await h.boot(database);
  assert.deepEqual(await signatures(h, database), before);
  const free = new pg.Client({ connectionString: database.url });
  await free.connect();
  try {
    assert.equal((await free.query("SELECT pg_try_advisory_lock($1) AS locked", [BOOT_MIGRATION_LOCK])).rows[0].locked, true);
  } finally {
    await free.end();
  }
});

test("an upgraded Prisma 7 database matches a fresh Prisma 8 database and repeated starts change nothing", { timeout }, async () => {
  const h = await harness();
  const upgraded = await h.create();
  await h.prisma(upgraded, ["migrate", "deploy"]);
  await coreFixture(h, upgraded);
  const before = await snapshot(h, upgraded);
  await Promise.all([h.boot(upgraded), h.boot(upgraded)]);
  await assertCurrent(h, upgraded);
  assert.deepEqual(await snapshot(h, upgraded), before);
  const history = (await h.query(upgraded, `SELECT * FROM "_prisma_migrations" ORDER BY migration_name`)).rows;
  const signed = await signatures(h, upgraded);
  await h.boot(upgraded);
  assert.deepEqual((await h.query(upgraded, `SELECT * FROM "_prisma_migrations" ORDER BY migration_name`)).rows, history);
  assert.deepEqual(await signatures(h, upgraded), signed);
  const fresh = await h.create();
  await h.boot(fresh);
  assert.deepEqual(await catalog(h, upgraded), await catalog(h, fresh));
});

test("a non-public schema is refused before anything is created", { timeout }, async () => {
  const h = await harness();
  const database = await h.create(undefined, "hub");
  await assert.rejects(h.boot(database), (error: unknown) => {
    assert.match(String((error as { stderr?: string }).stderr), /public schema/);
    return true;
  });
  const tables = await h.query(
    database,
    `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema')`,
  );
  assert.equal(tables.rows[0].n, 0);
});

test("a failed compatibility copy rolls back all data and requires explicit Prisma recovery", { timeout }, async () => {
  const h = await harness();
  const database = await h.create();
  const old = await h.config(legacy, "old");
  await h.prisma(database, ["migrate", "deploy"], old.file);
  await coreFixture(h, database);
  await contentFixture(h, database);
  await partitionFixture(h, database);
  await h.query(database, `ALTER TABLE "RequestLogContent" OWNER TO ${identifier(h.reader)}`);
  const before = await snapshot(h, database);
  const broken = await h.config([...legacy, COMPATIBILITY_MIGRATION], "fault");
  await writeFile(
    path.join(broken.migrationPath, COMPATIBILITY_MIGRATION, "migration.sql"),
    (await readFile(bridgePath, "utf8")).replace("COMMIT;", "SELECT 1 / 0;\nCOMMIT;"),
  );
  await assert.rejects(h.prisma(database, ["migrate", "deploy"], broken.file));
  assert.deepEqual(await snapshot(h, database), before);
  assert.equal((await h.query(database, `SELECT relkind FROM pg_class WHERE oid = '"RequestLogContent"'::regclass`)).rows[0].relkind, "p");
  const failed = (await h.query(database, `SELECT * FROM "_prisma_migrations" WHERE finished_at IS NULL AND rolled_back_at IS NULL`)).rows;
  assert.equal(failed.length, 1);
  await assert.rejects(h.boot(database));
  await assert.rejects(h.recover(database), (error: unknown) => {
    assert.match(String((error as { stderr?: string }).stderr), /published compatibility checksum/);
    return true;
  });
  assert.deepEqual(
    (await h.query(database, `SELECT * FROM "_prisma_migrations" WHERE finished_at IS NULL AND rolled_back_at IS NULL`)).rows,
    failed,
  );
  await h.prisma(database, ["migrate", "resolve", "--rolled-back", COMPATIBILITY_MIGRATION]);
  await h.boot(database);
  await assertCurrent(h, database);
  assert.deepEqual(await snapshot(h, database), before);
  assert.equal(
    (
      await h.query(
        database,
        `SELECT pg_get_userbyid(relowner) AS owner
    FROM pg_class WHERE oid = '"RequestLogContent"'::regclass`,
      )
    ).rows[0].owner,
    h.reader,
  );
});

test("normal concurrent boots recover an interrupted published migration and preserve all data", { timeout }, async () => {
  const h = await harness();
  const old = await h.config(legacy, "before-interruption");
  for (const schema of ["public"]) {
    const database = await h.create(undefined, schema);
    await h.prisma(database, ["migrate", "deploy"], old.file);
    await coreFixture(h, database);
    await contentFixture(h, database);
    await partitionFixture(h, database);
    const before = await snapshot(h, database);
    const blocker = new pg.Client({ connectionString: database.url });
    await blocker.connect();
    try {
      await blocker.query(`BEGIN; LOCK TABLE ${identifier(schema)}."RequestLog" IN ACCESS EXCLUSIVE MODE`);
      const migration = h.prisma(database, ["migrate", "deploy"]).then(
        () => null,
        (error: unknown) => error,
      );
      let pid: number | undefined;
      for (let attempt = 0; attempt < 600; attempt += 1) {
        const active = await h.query(
          database,
          `SELECT pid FROM pg_stat_activity WHERE datname = current_database()
          AND pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND query LIKE '%CREATE TABLE "RequestLogContent_plain"%'`,
        );
        pid = active.rows[0]?.pid;
        if (pid) break;
        await delay(100);
      }
      assert.ok(pid, "the published migration must reach its transactional table lock");
      await assert.rejects(h.recover(database), (error: unknown) => {
        assert.match(String((error as { stderr?: string }).stderr), /Another migration is running/);
        return true;
      });
      await h.query(database, "SELECT pg_terminate_backend($1)", [pid]);
      await blocker.query("ROLLBACK");
      assert.ok(await migration, "the interrupted migration must fail");
    } finally {
      await blocker.end();
    }
    assert.deepEqual(await snapshot(h, database), before);
    const failed = (await h.query(database, `SELECT * FROM "_prisma_migrations" WHERE finished_at IS NULL AND rolled_back_at IS NULL`)).rows;
    assert.equal(failed.length, 1);
    await h.query(database, 'CREATE TABLE "RequestLogContent_plain" (id int)');
    await assert.rejects(h.boot(database), (error: unknown) => {
      assert.match(String((error as { stderr?: string }).stderr), /does not match a rolled-back/);
      return true;
    });
    assert.deepEqual(
      (await h.query(database, `SELECT * FROM "_prisma_migrations" WHERE finished_at IS NULL AND rolled_back_at IS NULL`)).rows,
      failed,
    );
    await h.query(database, 'DROP TABLE "RequestLogContent_plain"');
    await Promise.all([h.boot(database), h.boot(database)]);
    const recovered = (await h.query(database, `SELECT * FROM "_prisma_migrations" WHERE id = $1`, [failed[0].id])).rows[0];
    assert.ok(recovered.rolled_back_at);
    assert.equal(recovered.finished_at, null);
    await assert.rejects(h.recover(database));
    await h.boot(database);
    await assertCurrent(h, database);
    assert.deepEqual(await snapshot(h, database), before);
    const free = new pg.Client({ connectionString: database.url });
    await free.connect();
    try {
      assert.equal((await free.query("SELECT pg_try_advisory_lock($1) AS locked", [PRISMA_MIGRATION_LOCK])).rows[0].locked, true);
    } finally {
      await free.end();
    }
  }
});

test("an unbaselined existing database is refused without altering its data", { timeout }, async () => {
  const h = await harness();
  const database = await h.create();
  await h.query(database, `CREATE TABLE "preserved" (value text); INSERT INTO "preserved" VALUES ('keep');`);
  await assert.rejects(h.boot(database), (error: unknown) => {
    assert.match(String((error as { stderr?: string }).stderr), /No automatic baseline/);
    return true;
  });
  assert.deepEqual((await h.query(database, `SELECT * FROM "preserved"`)).rows, [{ value: "keep" }]);
});

test("compatibility recovery refuses a partially applied regular migration", { timeout }, async () => {
  const h = await harness();
  const database = await h.create();
  const broken = await h.config([...legacy, COMPATIBILITY_MIGRATION, CONTENT_SIZE_MIGRATION], "regular-failure");
  const file = path.join(broken.migrationPath, CONTENT_SIZE_MIGRATION, "migration.sql");
  await writeFile(file, `ALTER TABLE "RequestLogContent" ADD COLUMN "partial" TEXT;\n`);
  await h.prisma(database, ["migrate", "deploy"], (await h.config([...legacy, COMPATIBILITY_MIGRATION], "through-bridge")).file);
  await h.query(database, 'ALTER TABLE "RequestLogContent" ADD COLUMN "partial" TEXT');
  await assert.rejects(h.prisma(database, ["migrate", "deploy"], broken.file));
  const before = (await h.query(database, 'SELECT * FROM "_prisma_migrations" ORDER BY started_at')).rows;
  await assert.rejects(h.boot(database));
  await assert.rejects(h.recover(database), (error: unknown) => {
    assert.match(String((error as { stderr?: string }).stderr), /published compatibility checksum/);
    return true;
  });
  assert.deepEqual((await h.query(database, 'SELECT * FROM "_prisma_migrations" ORDER BY started_at')).rows, before);
  assert.equal(
    (
      await h.query(
        database,
        `SELECT count(*)::int AS n FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'RequestLogContent' AND column_name = 'partial'`,
      )
    ).rows[0].n,
    1,
  );
});

const MCP_LEVELS_MIGRATION = "20261124094042_mcp_access_levels";
const RELEASED_HEAD_MIGRATION = "20261201110000_knowledge_document_bytes";

async function migrationFolders() {
  return (await readdir(migrations, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

async function mcpFixture(h: Harness, database: Database, access: string | null) {
  await h.query(
    database,
    `
    INSERT INTO "Organization" ("id", "alias") VALUES ('mcp-company', 'MCP company');
    INSERT INTO "McpServer" ("id", "name", "url", "updatedAt") VALUES ('mcp-server', 'MCP server', 'https://mcp.example.test/mcp', now());
    INSERT INTO "McpRole" ("id", "serverId", "key", "name", "actions", "updatedAt") VALUES ('mcp-role', 'mcp-server', 'reader', 'Reader', ARRAY['read'], now());
  `,
  );
  if (access === null) {
    await h.query(
      database,
      `INSERT INTO "McpAssignment" ("id", "serverId", "orgId", "mode", "blockedTools", "roleId")
      VALUES ('mcp-rule', 'mcp-server', 'mcp-company', 'allow', ARRAY['purge'], 'mcp-role')`,
    );
    return;
  }
  await h.query(
    database,
    `INSERT INTO "McpAssignment" ("id", "serverId", "orgId", "mode", "access", "extraTools", "blockedTools", "blockedActions", "roleId")
    VALUES ('mcp-rule', 'mcp-server', 'mcp-company', 'allow', $1, ARRAY['close'], ARRAY['purge'], ARRAY['delete'], 'mcp-role')`,
    [access],
  );
}

async function appliedMigrations(h: Harness, database: Database) {
  return (
    await h.query(
      database,
      `SELECT migration_name FROM "_prisma_migrations"
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`,
    )
  ).rows.map((row) => row.migration_name);
}

test("dropping the legacy MCP access model keeps converted rules and refuses unconverted ones without changes", { timeout }, async () => {
  const folders = await migrationFolders();
  assert.ok(folders.includes(RELEASED_HEAD_MIGRATION) && folders.includes(MCP_LEGACY_DROP_MIGRATION));
  assert.ok(MCP_LEGACY_DROP_MIGRATION > RELEASED_HEAD_MIGRATION);
  const h = await harness();
  const released = await h.config(
    folders.filter((name) => name <= RELEASED_HEAD_MIGRATION),
    "mcp-released",
  );
  const beforeLevels = await h.config(
    folders.filter((name) => name < MCP_LEVELS_MIGRATION),
    "mcp-before-levels",
  );

  const convertedDb = await h.create();
  await h.prisma(convertedDb, ["migrate", "deploy"], released.file);
  const unconvertedDb = await h.create(convertedDb);
  await mcpFixture(h, convertedDb, "read");
  await h.boot(convertedDb);
  await assertCurrent(h, convertedDb);
  const kept = await h.query(convertedDb, `SELECT "id", "serverId", "orgId", "access", "extraTools", "blockedTools" FROM "McpAssignment"`);
  assert.deepEqual(kept.rows, [
    { id: "mcp-rule", serverId: "mcp-server", orgId: "mcp-company", access: "read", extraTools: ["close"], blockedTools: ["purge"] },
  ]);
  const gone = await h.query(
    convertedDb,
    `SELECT to_regclass('"McpRole"') AS role, (SELECT count(*)::int FROM pg_attribute
    WHERE attrelid = '"McpAssignment"'::regclass AND attname IN ('mode', 'blockedActions', 'roleId') AND NOT attisdropped) AS columns`,
  );
  assert.deepEqual(gone.rows[0], { role: null, columns: 0 });

  const beforeLevelsDb = await h.create();
  await h.prisma(beforeLevelsDb, ["migrate", "deploy"], beforeLevels.file);
  for (const [label, database, access] of [
    ["unconverted", unconvertedDb, ""],
    ["before-levels", beforeLevelsDb, null],
  ] as const) {
    await mcpFixture(h, database, access);
    const history = await appliedMigrations(h, database);
    const rows = (await h.query(database, `SELECT * FROM "McpAssignment"`)).rows;
    await assert.rejects(h.boot(database), (error: unknown) => {
      const stderr = String((error as { stderr?: string }).stderr);
      assert.match(stderr, /1 MCP access rule was never converted to access levels/, label);
      assert.match(stderr, /Start any LLM Hub release from v2026\.11\.24 up to the release before this one/);
      return true;
    });
    assert.deepEqual(await appliedMigrations(h, database), history, label);
    assert.deepEqual((await h.query(database, `SELECT * FROM "McpAssignment"`)).rows, rows, label);
    assert.equal((await h.query(database, `SELECT count(*)::int AS n FROM "McpRole"`)).rows[0].n, 1, label);
    if (label === "unconverted") {
      await h.query(database, `UPDATE "McpAssignment" SET "access" = 'inherit' WHERE "id" = 'mcp-rule'`);
      await h.boot(database);
      await assertCurrent(h, database);
      assert.equal((await h.query(database, `SELECT "access" FROM "McpAssignment"`)).rows[0].access, "inherit");
    }
  }
});
