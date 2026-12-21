import assert from "node:assert/strict";
import { test } from "bun:test";
import { existsSync } from "node:fs";
import {
  LEGACY_BASELINE,
  RELEASE_CANDIDATE_SIGNATURES,
  databaseSchemaProblem,
  migrateDatabase,
  migrationFailureHelp,
  validateMigrationEnv,
} from "../../scripts/migrate-deploy.mjs";
import {
  McpAccessRefused,
  mcpAccessDecision,
  mcpAccessRefusal,
  preflightRetryable,
  readMcpAccessState,
} from "../../scripts/mcp-access-preflight.mjs";

const env = {
  NODE_ENV: "production" as const,
  DATABASE_URL: "postgresql://example:example@127.0.0.1/llmhub",
  APP_SECRET: "test-app-secret-aaaaaaaaaaaaaaaaaaaa",
};

type State = { legacy: boolean; occupied: boolean; signature: string | null };
type Result = { code: number; signal: null; output: string };

function database(state: State, events: string[] = []) {
  return async () => ({
    lock: async () => {
      events.push("lock");
    },
    state: async () => state,
    close: async () => {
      events.push("close");
    },
  });
}

const legacyDatabase = (events?: string[]) => database({ legacy: true, occupied: true, signature: null }, events);
const signedDatabase = database({ legacy: true, occupied: true, signature: "hash" });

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
  const result = await migrateDatabase({
    env,
    write: () => {},
    open: legacyDatabase(events),
    runOrm: orm(0, modern),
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
  for (const open of [signedDatabase, database({ legacy: false, occupied: false, signature: null })]) {
    const modern: string[][] = [];
    const result = await migrateDatabase({
      env,
      write: () => {},
      open,
      runOrm: orm(1, modern),
      run: async () => assert.fail("the Prisma 7 history must not run"),
    });
    assert.deepEqual(modern, [["db", "migrate", "--no-advance-ref", "--json"]]);
    assert.equal(result.schemaChanged, true);
  }
});

test("a database an earlier Prisma release candidate signed is signed again at its migration before migrating", async () => {
  for (const [hash, migration] of RELEASE_CANDIDATE_SIGNATURES) {
    const modern: string[][] = [];
    const messages: string[] = [];
    const statuses: unknown[] = [];
    const result = await migrateDatabase({
      env,
      write: (message: string) => messages.push(message),
      runOrm: orm(0, modern),
      onStatus: (status: unknown) => statuses.push(status),
      open: database({ legacy: true, occupied: true, signature: hash }),
      run: async () => assert.fail("the Prisma 7 history must not run"),
      preflight: async () => assert.fail("a signed database skips the preflight"),
    });
    assert.deepEqual(modern, [
      ["db", "sign", "--contract", migration, "--no-advance-ref", "--json"],
      ["db", "migrate", "--no-advance-ref", "--json"],
    ]);
    assert.ok(messages.some((message) => message.includes(migration)));
    assert.equal(result.schemaChanged, true);
    assert.deepEqual(statuses[0], { schemaChanged: true });
  }
});

test("a refused signature for an earlier release candidate stops before migrating", async () => {
  const [hash] = RELEASE_CANDIDATE_SIGNATURES.keys();
  const modern: string[][] = [];
  const statuses: unknown[] = [];
  await assert.rejects(
    migrateDatabase({
      env,
      write: () => {},
      runOrm: orm(0, modern, "sign"),
      onStatus: (status: unknown) => statuses.push(status),
      open: database({ legacy: false, occupied: true, signature: hash! }),
      run: async () => assert.fail("the Prisma 7 history must not run"),
    }),
    /not signed for this Prisma release/,
  );
  assert.deepEqual(
    modern.map((args) => args[1]),
    ["sign"],
  );
  assert.deepEqual(statuses, [{ schemaChanged: true }]);
});

test("every release candidate signature names a shipped migration package", () => {
  assert.equal(new Set(RELEASE_CANDIDATE_SIGNATURES.values()).size, RELEASE_CANDIDATE_SIGNATURES.size);
  assert.ok(RELEASE_CANDIDATE_SIGNATURES.has("716a29e26100c28f462ae8e38f9d19142bd8009f642d80960e825df96e3e251e"));
  for (const [hash, migration] of RELEASE_CANDIDATE_SIGNATURES) {
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.ok(existsSync(`prisma/contract-migrations/app/${migration}/migration.json`), migration);
  }
});

test("a nonempty database without any history is refused without running Prisma", async () => {
  await assert.rejects(
    migrateDatabase({
      env,
      write: () => {},
      open: database({ legacy: false, occupied: true, signature: null }),
      run: async () => assert.fail("no Prisma 7 run"),
      runOrm: async () => assert.fail("no Prisma 8 run"),
    }),
    /No automatic baseline/,
  );
});

test("a database that differs from the published schema is not signed or migrated", async () => {
  const modern: string[][] = [];
  await assert.rejects(
    migrateDatabase({ env, write: () => {}, open: legacyDatabase(), run: noPending, runOrm: orm(0, modern, "sign") }),
    /does not match the schema of the published Prisma 7 migrations/,
  );
  assert.deepEqual(
    modern.map((args) => args[1]),
    ["sign"],
  );
});

test("a failed Prisma 8 migration stops the start", async () => {
  await assert.rejects(
    migrateDatabase({ env, write: () => {}, open: signedDatabase, run: noPending, runOrm: orm(0, [], "migrate") }),
    /Applying the Prisma 8 migrations failed/,
  );
});

test("a non-public schema is refused before connecting", async () => {
  assert.match(String(databaseSchemaProblem("postgresql://a:b@localhost/db?schema=hub")), /public schema/);
  assert.equal(databaseSchemaProblem("postgresql://a:b@localhost/db?schema=public"), null);
  await assert.rejects(
    migrateDatabase({
      env: { ...env, DATABASE_URL: `${env.DATABASE_URL}?schema=hub` },
      write: () => {},
      open: async () => assert.fail("must not connect"),
    }),
    /public schema/,
  );
});

test("an unreachable database is retried with bounded attempts before giving up", async () => {
  let opens = 0;
  const delays: number[] = [];
  await assert.rejects(
    migrateDatabase({
      env,
      write: () => {},
      attempts: 3,
      delayMs: 3,
      wait: async (ms: number) => {
        delays.push(ms);
      },
      open: async () => {
        opens += 1;
        throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      },
    }),
    /refused/,
  );
  assert.equal(opens, 3);
  assert.deepEqual(delays, [3, 3]);
  let failures = 0;
  await assert.rejects(
    migrateDatabase({
      env,
      write: () => {},
      wait: async () => assert.fail("no retry"),
      open: async () => {
        failures += 1;
        throw Object.assign(new Error("password authentication failed"), { code: "28P01" });
      },
    }),
    /password/,
  );
  assert.equal(failures, 1);
});

test("migration output reaches the operator before the command exits and is not repeated", async () => {
  const messages: string[] = [];
  await migrateDatabase({
    env,
    open: legacyDatabase(),
    runOrm: orm(),
    write: (message: string) => messages.push(message),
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
    await migrateDatabase({
      env,
      open: legacyDatabase(),
      runOrm: orm(),
      write: () => {},
      delayMs: 3,
      wait: async (ms: number) => {
        delays.push(ms);
      },
      run: async () => ({ code: ++calls < 3 ? 1 : 0, signal: null, output: code }),
    });
    assert.equal(calls, 3);
    assert.deepEqual(delays, [3, 3]);
  }
});

test("startup retries a schema creation race with another start but no other unique violation", async () => {
  let calls = 0;
  const delays: number[] = [];
  await migrateDatabase({
    env,
    open: legacyDatabase(),
    runOrm: orm(),
    write: () => {},
    delayMs: 3,
    wait: async (ms: number) => {
      delays.push(ms);
    },
    run: async () => ({
      code: ++calls < 2 ? 1 : 0,
      signal: null,
      output: "Error: P2002: Unique constraint failed on the fields: (`nspname`)\n",
    }),
  });
  assert.equal(calls, 2);
  assert.deepEqual(delays, [3]);
  calls = 0;
  await assert.rejects(
    migrateDatabase({
      env,
      open: legacyDatabase(),
      runOrm: orm(),
      write: () => {},
      wait: async () => {
        assert.fail("a migration that fails on an existing schema must not retry");
      },
      run: async () => {
        calls += 1;
        return {
          code: 1,
          signal: null,
          output:
            'Error: P3018\n\nA migration failed to apply.\n\nDatabase error:\nError: Schema engine error:\nERROR: schema "hub" already exists\n',
        };
      },
    }),
    /A migration failed/,
  );
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(
    migrateDatabase({
      env,
      open: legacyDatabase(),
      runOrm: orm(),
      write: () => {},
      wait: async () => {
        assert.fail("other unique violations must not retry");
      },
      run: async () => {
        calls += 1;
        return { code: 1, signal: null, output: "Error: P2002: Unique constraint failed on the fields: (`email`)\n" };
      },
    }),
    /migrations failed/,
  );
  assert.equal(calls, 1);
});

test("unreachable databases stop the Prisma 7 step after bounded retries", async () => {
  let calls = 0;
  let waits = 0;
  await assert.rejects(
    migrateDatabase({
      env,
      open: legacyDatabase(),
      runOrm: orm(),
      write: () => {},
      attempts: 3,
      wait: async () => {
        waits += 1;
      },
      run: async () => {
        calls += 1;
        return { code: 1, signal: null, output: "P1001" };
      },
    }),
    /migrations failed/,
  );
  assert.equal(calls, 3);
  assert.equal(waits, 2);
});

test("failed Prisma 7 migrations stop without reset, baseline, resolve, record changes, or signing", async () => {
  for (const code of ["P3009", "P3018", "P1000"]) {
    const commands: string[][] = [];
    const modern: string[][] = [];
    await assert.rejects(
      migrateDatabase({
        env,
        open: legacyDatabase(),
        runOrm: orm(0, modern),
        write: () => {},
        recover: null,
        wait: async () => {
          assert.fail("permanent failures must not retry inside the migration step");
        },
        run: async (args: string[]) => {
          commands.push(args);
          return { code: 1, signal: null, output: code };
        },
      }),
    );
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
    await assert.rejects(
      migrateDatabase({
        env: candidate,
        open: async () => assert.fail("invalid environment"),
        run: async () => {
          assert.fail("invalid environment");
        },
      }),
    );
  }
});

test("verified P3009 recovery retries deploy once and retains conservative schema status", async () => {
  let calls = 0;
  let recoveries = 0;
  const result = await migrateDatabase({
    env,
    open: legacyDatabase(),
    runOrm: orm(),
    write: () => {},
    wait: async () => {},
    recover: async (options) => {
      assert.equal(options?.automatic, true);
      recoveries++;
    },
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
    await assert.rejects(
      migrateDatabase({
        env,
        open: legacyDatabase(),
        runOrm: orm(),
        write: () => {},
        wait: async () => {},
        recover: async () => {
          recoveries++;
          if (refuses) throw new Error("Verification refused");
        },
        run: async () => {
          calls++;
          return { code: 1, signal: null, output: "P3009" };
        },
      }),
    );
    assert.equal(recoveries, 1);
    assert.equal(calls, refuses ? 1 : 2);
  }
  for (const code of ["P3005", "P3018"]) {
    await assert.rejects(
      migrateDatabase({
        env,
        open: legacyDatabase(),
        runOrm: orm(),
        write: () => {},
        recover: async () => assert.fail("not a recovery trigger"),
        run: async () => ({ code: 1, signal: null, output: code }),
      }),
    );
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
    const result = await migrateDatabase({
      env,
      open: legacyDatabase(),
      runOrm,
      write: () => {},
      run: async () => ({ code: 0, signal: null, output }),
    });
    assert.equal(result?.schemaChanged, expected);
  }
});

const converted = { tracked: true, dropApplied: false, legacyColumns: true, unconverted: 0 };

test("the MCP access preflight refuses only a pending drop over unconverted legacy rules", () => {
  assert.deepEqual(mcpAccessDecision({ ...converted, unconverted: 2 }), { refuse: true, unconverted: 2 });
  for (const state of [
    converted,
    { ...converted, unconverted: 2, dropApplied: true },
    { ...converted, unconverted: 2, legacyColumns: false },
    { tracked: false, dropApplied: false, legacyColumns: false, unconverted: 0 },
  ]) {
    assert.deepEqual(mcpAccessDecision(state), { refuse: false, unconverted: 0 });
  }
  assert.match(mcpAccessRefusal(1), /^1 MCP access rule was never converted/);
  assert.match(mcpAccessRefusal(3), /^3 MCP access rules were never converted/);
  assert.match(mcpAccessRefusal(3), /from v2026\.11\.24 up to the release before this one/);
  assert.match(mcpAccessRefusal(3), /Nothing was migrated or changed/);
});

test("the MCP access preflight reads the history, the columns, and only then the rows", async () => {
  const script = (answers: Record<string, unknown>[][]) => {
    const seen: string[] = [];
    const query = async (sql: string, values?: unknown[]) => {
      seen.push(sql);
      if (values) assert.deepEqual(values, ["20261202103933_drop_mcp_legacy_access"]);
      return { rows: answers.shift() ?? assert.fail(`unexpected query ${sql}`) };
    };
    return { seen, query };
  };
  const fresh = script([[{ tracked: false, assignments: false }]]);
  assert.deepEqual(await readMcpAccessState(fresh.query), { tracked: false, dropApplied: false, legacyColumns: false, unconverted: 0 });
  assert.equal(fresh.seen.length, 1);
  const dropped = script([[{ tracked: true, assignments: true }], [{ applied: true }]]);
  assert.equal((await readMcpAccessState(dropped.query)).dropApplied, true);
  assert.equal(dropped.seen.length, 2);
  const levels = script([
    [{ tracked: true, assignments: true }],
    [{ applied: false }],
    [{ attname: "mode" }, { attname: "access" }],
    [{ n: 4 }],
  ]);
  assert.deepEqual(await readMcpAccessState(levels.query), { tracked: true, dropApplied: false, legacyColumns: true, unconverted: 4 });
  assert.match(levels.seen[3], /WHERE "access" = ''/);
  const beforeLevels = script([[{ tracked: true, assignments: true }], [{ applied: false }], [{ attname: "mode" }], [{ n: 5 }]]);
  assert.equal((await readMcpAccessState(beforeLevels.query)).unconverted, 5);
  assert.doesNotMatch(beforeLevels.seen[3], /access/);
  for (const sql of [...fresh.seen, ...dropped.seen, ...levels.seen, ...beforeLevels.seen]) {
    assert.match(sql.trim(), /^SELECT\b/);
  }
});

test("a refused MCP access preflight stops before Prisma and is never retried", async () => {
  const messages: string[] = [];
  await assert.rejects(
    migrateDatabase({
      env,
      open: legacyDatabase(),
      runOrm: orm(),
      write: (message: string) => messages.push(message),
      wait: async () => assert.fail("a refusal must not retry"),
      preflight: async () => {
        throw new McpAccessRefused(2);
      },
      run: async () => assert.fail("migrate deploy must not run"),
    }),
    (error: unknown) => {
      assert.ok(error instanceof McpAccessRefused);
      assert.match(error.message, /^2 MCP access rules were never converted/);
      return true;
    },
  );
  assert.deepEqual(messages, ["[migrate] Completing the Prisma 7 migration history before handing the database to Prisma 8."]);
});

test("a busy or unreachable MCP access preflight retries before deploying, other failures stop", async () => {
  for (const code of ["55P03", "ECONNREFUSED", "57P03"]) {
    const messages: string[] = [];
    const commands: string[][] = [];
    let checks = 0;
    await migrateDatabase({
      env,
      open: legacyDatabase(),
      runOrm: orm(),
      write: (message: string) => messages.push(message),
      wait: async () => {},
      preflight: async () => {
        if (++checks === 1) throw Object.assign(new Error(code), { code });
        return converted;
      },
      run: async (args: string[]) => {
        commands.push(args);
        return { code: 0, signal: null, output: "No pending migrations to apply." };
      },
    });
    assert.equal(checks, 2);
    assert.deepEqual(commands, [["migrate", "deploy"]]);
    assert.match(messages[1], code === "55P03" ? /another start is migrating/ : /database not ready/);
  }
  assert.equal(preflightRetryable(Object.assign(new Error("denied"), { code: "28P01" })), false);
  await assert.rejects(
    migrateDatabase({
      env,
      open: legacyDatabase(),
      runOrm: orm(),
      write: () => {},
      wait: async () => assert.fail("not retryable"),
      preflight: async () => {
        throw Object.assign(new Error("denied"), { code: "28P01" });
      },
      run: async () => assert.fail("migrate deploy must not run"),
    }),
    /MCP access check before migrating failed \(28P01\)/,
  );
  let checks = 0;
  await assert.rejects(
    migrateDatabase({
      env,
      open: legacyDatabase(),
      runOrm: orm(),
      write: () => {},
      wait: async () => {},
      attempts: 3,
      preflight: async () => {
        checks += 1;
        throw Object.assign(new Error("lock"), { code: "55P03" });
      },
      run: async () => assert.fail("migrate deploy must not run"),
    }),
    /MCP access check before migrating failed \(55P03\)/,
  );
  assert.equal(checks, 3);
});

test("the MCP access preflight runs only before finishing a Prisma 7 history", async () => {
  for (const open of [signedDatabase, database({ legacy: false, occupied: false, signature: null })]) {
    await migrateDatabase({
      env,
      write: () => {},
      open,
      runOrm: orm(),
      preflight: async () => assert.fail("signed and fresh databases skip the preflight"),
      run: async () => assert.fail("the Prisma 7 history must not run"),
    });
  }
  const order: string[] = [];
  await migrateDatabase({
    env,
    write: () => {},
    open: legacyDatabase(order),
    runOrm: async (args: string[]) => {
      order.push(args[1]);
      return orm()(args);
    },
    preflight: async () => {
      order.push("preflight");
      return converted;
    },
    run: async () => {
      order.push("deploy");
      return { code: 0, signal: null, output: "No pending migrations to apply." };
    },
  });
  assert.deepEqual(order, ["lock", "preflight", "deploy", "sign", "migrate", "close"]);
});
