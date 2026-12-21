import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const RAW_SQL_MODULES = new Set(["lib/db/sql.ts", "lib/db/rollups.ts"]);
const RAW_SQL =
  /\.raw\s*\.\s*sql\b|\bfns\s*\.\s*raw\b|\braw\s*\([^)]*\)\s*`|relational-core\/expression|\$(?:queryRaw|executeRaw)(?:Unsafe|Typed)?\b/;
const PRISMA_7 = /@prisma\/client|@prisma\/adapter-pg|generated\/prisma\/client|generated\/prisma\/sql|\bPrisma\.[A-Z]/;

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "generated" || entry.name === "tests") return [];
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(file) : /\.[cm]?[jt]sx?$/.test(entry.name) ? [file] : [];
  });
}

function relative(file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

test("raw SQL stays in the database helper modules", () => {
  const violations = sourceFiles(root)
    .filter((file) => !RAW_SQL_MODULES.has(relative(file)))
    .filter((file) => RAW_SQL.test(readFileSync(file, "utf8")));
  assert.deepEqual(violations.map(relative), []);
});

test("application code uses only the Prisma 8 client", () => {
  const violations = sourceFiles(root).filter((file) => PRISMA_7.test(readFileSync(file, "utf8")));
  assert.deepEqual(violations.map(relative), []);
});
