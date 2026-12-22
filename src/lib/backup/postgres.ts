import "server-only";

import { spawn, type ChildProcess } from "node:child_process";
import { BackupError } from "@/lib/backup/errors";
import { CONTENT_TABLES } from "@/lib/backup/options";

const STDERR_KEPT = 4_000;
const URL_OPTIONS: Record<string, string> = {
  sslmode: "PGSSLMODE",
  sslrootcert: "PGSSLROOTCERT",
  sslcert: "PGSSLCERT",
  sslkey: "PGSSLKEY",
  host: "PGHOST",
  port: "PGPORT",
  options: "PGOPTIONS",
};

export function databaseName(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  return decodeURIComponent(url.pathname.replace(/^\/+/, "")) || decodeURIComponent(url.username);
}

export function withDatabase(databaseUrl: string, database: string): string {
  const url = new URL(databaseUrl);
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
}

export function connectionEnv(databaseUrl: string): Record<string, string> {
  const url = new URL(databaseUrl);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    LC_ALL: "C",
    PGAPPNAME: "llmhub-backup",
    PGCONNECT_TIMEOUT: "15",
    PGDATABASE: databaseName(databaseUrl),
  };
  if (url.hostname) env.PGHOST = url.hostname.replace(/^\[|\]$/g, "");
  if (url.port) env.PGPORT = url.port;
  if (url.username) env.PGUSER = decodeURIComponent(url.username);
  if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
  for (const [name, variable] of Object.entries(URL_OPTIONS)) {
    const value = url.searchParams.get(name);
    if (value) env[variable] = value === "no-verify" ? "require" : value;
  }
  return env;
}

function exitOf(child: ChildProcess): Promise<{ code: number | null; error: NodeJS.ErrnoException | null }> {
  return new Promise((resolve) => {
    child.once("error", (error) => resolve({ code: null, error }));
    child.once("close", (code) => resolve({ code, error: null }));
  });
}

function collectErrors(child: ChildProcess): () => string {
  let text = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (part: string) => {
    text = (text + part).slice(-STDERR_KEPT);
  });
  return () => text.trim();
}

function toolError(tool: "pg_dump" | "pg_restore", exit: Awaited<ReturnType<typeof exitOf>>, detail: string): BackupError {
  if (exit.error?.code === "ENOENT") return new BackupError("TOOL_MISSING", tool);
  if (detail.includes("server version mismatch")) return new BackupError("VERSION_MISMATCH", detail);
  return new BackupError(tool === "pg_dump" ? "DUMP_FAILED" : "RESTORE_FAILED", detail || exit.error?.message || `exit ${exit.code}`);
}

export function dumpArguments(includeContent: boolean): string[] {
  const skipped = includeContent ? [] : CONTENT_TABLES.map((table) => `--exclude-table-data-and-children=public."${table}"`);
  return ["--format=custom", "--compress=zstd:3", "--no-password", "--lock-wait-timeout=60000", ...skipped];
}

export async function* dumpDatabase(input: { databaseUrl: string; includeContent: boolean; signal?: AbortSignal }): AsyncGenerator<Uint8Array> {
  const child = spawn("pg_dump", dumpArguments(input.includeContent), {
    env: connectionEnv(input.databaseUrl) as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exit = exitOf(child);
  const errors = collectErrors(child);
  const stop = () => child.kill("SIGTERM");
  input.signal?.addEventListener("abort", stop, { once: true });
  if (input.signal?.aborted) stop();
  let finished = false;
  try {
    for await (const part of child.stdout) yield part as Uint8Array;
    const result = await exit;
    finished = true;
    if (input.signal?.aborted) throw new BackupError("INTERRUPTED");
    if (result.code !== 0) throw toolError("pg_dump", result, errors());
  } finally {
    input.signal?.removeEventListener("abort", stop);
    if (!finished) stop();
  }
}

async function runRestoreTool(args: string[], databaseUrl?: string): Promise<void> {
  const env = databaseUrl ? connectionEnv(databaseUrl) : { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", LC_ALL: "C" };
  const child = spawn("pg_restore", args, { env: env as NodeJS.ProcessEnv, stdio: ["ignore", "ignore", "pipe"] });
  const errors = collectErrors(child);
  const result = await exitOf(child);
  if (result.code !== 0) throw toolError("pg_restore", result, errors());
}

export function checkDump(file: string): Promise<void> {
  return runRestoreTool(["--file=/dev/null", file]);
}

export function loadDump(file: string, databaseUrl: string): Promise<void> {
  const database = databaseName(databaseUrl);
  return runRestoreTool(
    ["--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges", "--no-password", `--dbname=${database}`, file],
    databaseUrl,
  );
}
