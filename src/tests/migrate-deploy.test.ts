import assert from "node:assert/strict";
import test from "node:test";
import {
  LEGACY_BASELINE,
  databaseSchemaProblem,
  migrateDatabase,
  migrationFailureHelp,
  validateMigrationEnv,
} from "../../scripts/migrate-deploy.mjs";

const env = {
  NODE_ENV: "production" as const,
  DATABASE_URL: "postgresql://example:example@127.0.0.1/llmhub",
  APP_SECRET: "test-app-secret-aaaaaaaaaaaaaaaaaaaa",
};

type State = { legacy: boolean; occupied: boolean; marker: string | null };
type Result = { code: number; signal: null; output: string };

function database(state: State, events: string[] = []) {
  return async () => ({
    lock: async () => { events.push("lock"); },
    state: async () => state,
    close: async () => { events.push("close"); },
  });
}

const legacyDatabase = (events?: string[]) => database({ legacy: true, occupied: true, marker: null }, events);
const signedDatabase = database({ legacy: true, occupied: true, marker: "hash" });

function envelope(result: object): string {
  return `${JSON.stringify({ kind: "step-started", step: "x" })}\n${JSON.stringify({ kind: "result", envelope: { ok: true, result } })}\n`;
}

function orm(applied = 0, commands: string[][] = [], failing?: string): (args: string[]) => Promise<Result> {
  return async (args) => {
    commands.push(args);
    if (failing && args.includes(failing)) return { code: 4, signal: null, output: "failed" };
    return { code: 0, signal: null, output: envelope({ migrationsApplied: applied, summary: applied ? "Applied" : "Already up to date" }) };
  };
}

const noPending = async (): Promise<Result> => ({ code: 0, signal: null, output: "No pending migrations to apply." });

test("a Prisma 7 database completes its history, is signed with the baseline, and then migrates with Prisma 8", async () => {
  const legacy: string[][] = [];
  const modern: string[][] = [];
  const events: string[] = [];
  const result = await migrateDatabase({ env, write: () => {}, open: legacyDatabase(events), runOrm: orm(0, modern),
    run: async (args: string[], actual: typeof env) => {
      assert.equal(actual, env);
      legacy.push(args);
      return { code: 0, signal: null, output: "No pending migrations to apply." };
    },
  });
  assert.deepEqual(legacy, [["migrate", "deploy"]]);
  assert.deepEqual(modern, [
    ["db", "sign", "--contract", LEGACY_BASELINE, "--no-advance-ref", "--json"],
    ["db", "migrate", "--no-advance-ref", "--json"],
  ]);
  assert.deepEqual(events, ["lock", "close"]);
  assert.equal(result.schemaChanged, false);
});

test("a signed database skips the Prisma 7 history and a fresh database migrates from the baseline", async () => {
  for (const open of [signedDatabase, database({ legacy: false, occupied: false, marker: null })]) {
    const modern: string[][] = [];
    const result = await migrateDatabase({ env, write: () => {}, open, runOrm: orm(1, modern),
      run: async () => assert.fail("the Prisma 7 history must not run"),
    });
    assert.deepEqual(modern, [["db", "migrate", "--no-advance-ref", "--json"]]);
    assert.equal(result.schemaChanged, true);
  }
});

test("a nonempty database without any history is refused without running Prisma", async () => {
  await assert.rejects(migrateDatabase({ env, write: () => {}, open: database({ legacy: false, occupied: true, marker: null }),
    run: async () => assert.fail("no Prisma 7 run"), runOrm: async () => assert.fail("no Prisma 8 run"),
  }), /No automatic baseline/);
});

test("a database that differs from the published schema is not signed or migrated", async () => {
  const modern: string[][] = [];
  await assert.rejects(migrateDatabase({ env, write: () => {}, open: legacyDatabase(), run: noPending, runOrm: orm(0, modern, "sign") }),
    /does not match the schema of the published Prisma 7 migrations/);
  assert.deepEqual(modern.map((args) => args[1]), ["sign"]);
});

test("a failed Prisma 8 migration stops the start", async () => {
  await assert.rejects(migrateDatabase({ env, write: () => {}, open: signedDatabase, run: noPending, runOrm: orm(0, [], "migrate") }),
    /Applying the Prisma 8 migrations failed/);
});

test("a non-public schema is refused before connecting", async () => {
  assert.match(String(databaseSchemaProblem("postgresql://a:b@localhost/db?schema=hub")), /public schema/);
  assert.equal(databaseSchemaProblem("postgresql://a:b@localhost/db?schema=public"), null);
  await assert.rejects(migrateDatabase({ env: { ...env, DATABASE_URL: `${env.DATABASE_URL}?schema=hub` }, write: () => {},
    open: async () => assert.fail("must not connect"),
  }), /public schema/);
});

test("an unreachable database is retried with bounded attempts before giving up", async () => {
  let opens = 0;
  const delays: number[] = [];
  await assert.rejects(migrateDatabase({ env, write: () => {}, attempts: 3, delayMs: 3, wait: async (ms: number) => { delays.push(ms); },
    open: async () => { opens += 1; throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" }); },
  }), /refused/);
  assert.equal(opens, 3);
  assert.deepEqual(delays, [3, 3]);
  let failures = 0;
  await assert.rejects(migrateDatabase({ env, write: () => {}, wait: async () => assert.fail("no retry"),
    open: async () => { failures += 1; throw Object.assign(new Error("password authentication failed"), { code: "28P01" }); },
  }), /password/);
  assert.equal(failures, 1);
});

test("migration output reaches the operator before the command exits and is not repeated", async () => {
  const messages: string[] = [];
  await migrateDatabase({ env, open: legacyDatabase(), runOrm: orm(), write: (message: string) => messages.push(message),
    run: async (_args: string[], _env: typeof env, onOutput: (chunk: string) => void) => {
      onOutput("Applying migration\n");
      assert.deepEqual(messages.slice(1), ["Applying migration"]);
      onOutput("Migration applied\n");
      return { code: 0, signal: null, output: "Applying migration\nMigration applied\n" };
    },
  });
  assert.deepEqual(messages.slice(1, 3), ["Applying migration", "Migration applied"]);
});

test("startup retries only transient database and migration-lock failures", async () => {
  for (const code of ["P1001", "P1002", "P1017"]) {
    let calls = 0;
    const delays: number[] = [];
    await migrateDatabase({ env, open: legacyDatabase(), runOrm: orm(), write: () => {}, delayMs: 3, wait: async (ms: number) => { delays.push(ms); },
      run: async () => ({ code: ++calls < 3 ? 1 : 0, signal: null, output: code }),
    });
    assert.equal(calls, 3);
    assert.deepEqual(delays, [3, 3]);
  }
});

test("startup retries a schema creation race with another start but no other unique violation", async () => {
  let calls = 0;
  const delays: number[] = [];
  await migrateDatabase({ env, open: legacyDatabase(), runOrm: orm(), write: () => {}, delayMs: 3, wait: async (ms: number) => { delays.push(ms); },
    run: async () => ({ code: ++calls < 2 ? 1 : 0, signal: null, output: "Error: P2002: Unique constraint failed on the fields: (`nspname`)\n" }),
  });
  assert.equal(calls, 2);
  assert.deepEqual(delays, [3]);
  calls = 0;
  await assert.rejects(migrateDatabase({ env, open: legacyDatabase(), runOrm: orm(), write: () => {},
    wait: async () => { assert.fail("a migration that fails on an existing schema must not retry"); },
    run: async () => {
      calls += 1;
      return { code: 1, signal: null, output: 'Error: P3018\n\nA migration failed to apply.\n\nDatabase error:\nError: Schema engine error:\nERROR: schema "hub" already exists\n' };
    },
  }), /A migration failed/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(migrateDatabase({ env, open: legacyDatabase(), runOrm: orm(), write: () => {},
    wait: async () => { assert.fail("other unique violations must not retry"); },
    run: async () => { calls += 1; return { code: 1, signal: null, output: "Error: P2002: Unique constraint failed on the fields: (`email`)\n" }; },
  }), /migrations failed/);
  assert.equal(calls, 1);
});

test("unreachable databases stop the Prisma 7 step after bounded retries", async () => {
  let calls = 0;
  let waits = 0;
  await assert.rejects(migrateDatabase({ env, open: legacyDatabase(), runOrm: orm(), write: () => {}, attempts: 3,
    wait: async () => { waits += 1; },
    run: async () => { calls += 1; return { code: 1, signal: null, output: "P1001" }; },
  }), /migrations failed/);
  assert.equal(calls, 3);
  assert.equal(waits, 2);
});

test("failed Prisma 7 migrations stop without reset, baseline, resolve, record changes, or signing", async () => {
  for (const code of ["P3009", "P3018", "P1000"]) {
    const commands: string[][] = [];
    const modern: string[][] = [];
    await assert.rejects(migrateDatabase({ env, open: legacyDatabase(), runOrm: orm(0, modern), write: () => {}, recover: null,
      wait: async () => { assert.fail("permanent failures must not retry inside the migration step"); },
      run: async (args: string[]) => {
        commands.push(args);
        return { code: 1, signal: null, output: code };
      },
    }));
    assert.deepEqual(commands, [["migrate", "deploy"]]);
    assert.deepEqual(modern, []);
  }
  assert.match(migrationFailureHelp("P3005"), /No automatic baseline/);
  assert.match(migrationFailureHelp("P3009"), /only the verified, fully rolled-back/);
  assert.match(migrationFailureHelp("P3018"), /migrate resolve/);
});

test("invalid startup configuration fails before invoking Prisma", async () => {
  for (const candidate of [
    { ...env, DATABASE_URL: "" },
    { ...env, APP_SECRET: "short" },
    { ...env, NODE_ENV: "test" as const },
  ]) {
    assert.throws(() => validateMigrationEnv(candidate));
    await assert.rejects(migrateDatabase({ env: candidate, open: async () => assert.fail("invalid environment"), run: async () => { assert.fail("invalid environment"); } }));
  }
});

test("verified P3009 recovery retries deploy once and retains conservative schema status", async () => {
  let calls = 0;
  let recoveries = 0;
  const result = await migrateDatabase({ env, open: legacyDatabase(), runOrm: orm(), write: () => {}, wait: async () => {},
    recover: async (options) => { assert.equal(options?.automatic, true); recoveries++; },
    run: async () => ({ code: ++calls === 1 ? 1 : 0, signal: null, output: calls === 1 ? "P3009" : "No pending migrations to apply." }),
  });
  assert.equal(calls, 2);
  assert.equal(recoveries, 1);
  assert.equal(result?.schemaChanged, "unknown");
});

test("recovery refusals and repeated migration failures never enter an immediate repair loop", async () => {
  for (const refuses of [true, false]) {
    let calls = 0;
    let recoveries = 0;
    await assert.rejects(migrateDatabase({ env, open: legacyDatabase(), runOrm: orm(), write: () => {}, wait: async () => {},
      recover: async () => { recoveries++; if (refuses) throw new Error("Verification refused"); },
      run: async () => { calls++; return { code: 1, signal: null, output: "P3009" }; },
    }));
    assert.equal(recoveries, 1);
    assert.equal(calls, refuses ? 1 : 2);
  }
  for (const code of ["P3005", "P3018"]) {
    await assert.rejects(migrateDatabase({ env, open: legacyDatabase(), runOrm: orm(), write: () => {}, recover: async () => assert.fail("not a recovery trigger"),
      run: async () => ({ code: 1, signal: null, output: code }),
    }));
  }
});

test("schema change evidence combines both histories and stays conservative without a Prisma 8 result", async () => {
  const cases: [string, number | undefined, boolean | "unknown"][] = [
    ["No pending migrations to apply.", 0, false],
    ["No pending migrations to apply.", 2, true],
    ["Applying migration x\nAll migrations applied.", 0, true],
    ["", 0, "unknown"],
    ["No pending migrations to apply.", undefined, "unknown"],
  ];
  for (const [output, applied, expected] of cases) {
    const runOrm = async () => ({ code: 0, signal: null, output: applied === undefined ? "" : envelope({ migrationsApplied: applied }) });
    const result = await migrateDatabase({ env, open: legacyDatabase(), runOrm, write: () => {}, run: async () => ({ code: 0, signal: null, output }) });
    assert.equal(result?.schemaChanged, expected);
  }
});
