import pg from "pg";
import { PRISMA_MIGRATION_LOCK } from "./recover-compatibility.mjs";

export const MCP_LEGACY_DROP_MIGRATION = "20261202103933_drop_mcp_legacy_access";
export const MCP_CONVERSION_FIRST_RELEASE = "v2026.11.24";
export const MCP_CONVERSION_EXAMPLE_RELEASE = "v2026.12.01";

const RETRYABLE_CONNECTION_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "57P03"]);
const LOCK_TIMEOUT_CODE = "55P03";

export class McpAccessRefused extends Error {
  constructor(unconverted) {
    super(mcpAccessRefusal(unconverted));
    this.name = "McpAccessRefused";
    this.unconverted = unconverted;
  }
}

export function mcpAccessRefusal(unconverted) {
  const rules = unconverted === 1 ? "1 MCP access rule was" : `${unconverted} MCP access rules were`;
  return (
    `${rules} never converted to access levels, and this update removes the old MCP access columns those rules still depend on. ` +
    "Nothing was migrated or changed, and the web server stays stopped. " +
    `Start any LLM Hub release from ${MCP_CONVERSION_FIRST_RELEASE} up to the release before this one (for example ${MCP_CONVERSION_EXAMPLE_RELEASE}) once against this database so it converts the rules at startup, then update to this release again.`
  );
}

export function mcpAccessDecision({ tracked, dropApplied, legacyColumns, unconverted }) {
  if (!tracked || dropApplied || !legacyColumns || unconverted < 1) return { refuse: false, unconverted: 0 };
  return { refuse: true, unconverted };
}

export function preflightBusy(error) {
  return error?.code === LOCK_TIMEOUT_CODE;
}

export function preflightRetryable(error) {
  if (preflightBusy(error)) return true;
  if (RETRYABLE_CONNECTION_CODES.has(error?.code)) return true;
  return error instanceof Error && /Connection terminated|timeout expired/i.test(error.message);
}

export async function readMcpAccessState(query) {
  const relations = (
    await query(`SELECT
    to_regclass('"_prisma_migrations"') IS NOT NULL AS tracked,
    to_regclass('"McpAssignment"') IS NOT NULL AS assignments`)
  ).rows[0];
  if (!relations.tracked) return { tracked: false, dropApplied: false, legacyColumns: false, unconverted: 0 };
  const dropApplied = (
    await query(
      `SELECT EXISTS (SELECT 1 FROM "_prisma_migrations"
    WHERE migration_name = $1 AND finished_at IS NOT NULL AND rolled_back_at IS NULL) AS applied`,
      [MCP_LEGACY_DROP_MIGRATION],
    )
  ).rows[0].applied;
  if (dropApplied || !relations.assignments) return { tracked: true, dropApplied, legacyColumns: false, unconverted: 0 };
  const columns = new Set(
    (
      await query(`SELECT attname FROM pg_attribute
    WHERE attrelid = to_regclass('"McpAssignment"') AND attnum > 0 AND NOT attisdropped
      AND attname IN ('mode', 'access')`)
    ).rows.map((row) => row.attname),
  );
  if (!columns.has("mode")) return { tracked: true, dropApplied, legacyColumns: false, unconverted: 0 };
  const unconverted = (
    await query(
      columns.has("access")
        ? `SELECT count(*)::int AS n FROM "McpAssignment" WHERE "access" = ''`
        : `SELECT count(*)::int AS n FROM "McpAssignment"`,
    )
  ).rows[0].n;
  return { tracked: true, dropApplied, legacyColumns: true, unconverted };
}

export async function checkMcpAccess({ env = process.env } = {}) {
  const url = new URL(env.DATABASE_URL);
  const schema = url.searchParams.get("schema") ?? "public";
  const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000 });
  client.on("error", () => {});
  try {
    await client.connect();
    await client.query("SET default_transaction_read_only = on");
    await client.query(`SET search_path TO "${schema.replaceAll('"', '""')}"`);
    await client.query("SET statement_timeout = '20s'");
    await client.query("SET lock_timeout = '10s'");
    await client.query("SELECT pg_advisory_lock($1)", [PRISMA_MIGRATION_LOCK]);
    const state = await readMcpAccessState((sql, values) => client.query(sql, values));
    await client.query("SELECT pg_advisory_unlock($1)", [PRISMA_MIGRATION_LOCK]);
    const decision = mcpAccessDecision(state);
    if (decision.refuse) throw new McpAccessRefused(decision.unconverted);
    return state;
  } finally {
    await client.end().catch(() => {});
  }
}
