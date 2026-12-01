#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const MIGRATIONS = "prisma/migrations";
const PACKAGES = "prisma/contract-migrations/app";
const FOLDER = /^(\d{14})_[a-z0-9_]+$/;
const PACKAGE = /^(\d{8}T\d{4})_[a-z0-9_]+$/;
const DEFAULT_BASE = "origin/main";
export const FINAL_LEGACY_MIGRATION = "20261201110000_knowledge_document_bytes";

function timestampOf(folder) {
  return FOLDER.exec(folder)?.[1] ?? null;
}

export function migrationOrderProblems(baseFolders, headFolders) {
  const base = baseFolders.filter((folder) => timestampOf(folder)).sort();
  const head = new Set(headFolders.filter((folder) => timestampOf(folder)));
  const problems = base
    .filter((folder) => !head.has(folder))
    .map((folder) => `${folder} exists on the base branch and must not be renamed or removed`);
  const newest = base.at(-1);
  if (!newest) return problems;
  const known = new Set(base);
  for (const folder of [...head].filter((name) => !known.has(name)).sort()) {
    if (timestampOf(folder) <= timestampOf(newest)) {
      problems.push(`${folder} must use a later timestamp than ${newest}, the newest migration on the base branch`);
    }
  }
  return problems;
}

export function migrationHistoryProblems(base, head) {
  return [
    ...migrationOrderProblems([...base.keys()], [...head.keys()]),
    ...[...base].flatMap(([name, sql]) =>
      head.has(name) && head.get(name) !== sql ? [`${name} exists on the base branch and its SQL must not change`] : [],
    ),
  ];
}

export function legacyFreezeProblems(headFolders) {
  return headFolders
    .filter((folder) => timestampOf(folder) && folder > FINAL_LEGACY_MIGRATION)
    .map((folder) => `${folder} adds a Prisma 7 migration; the Prisma 7 history is frozen, plan schema changes with prisma migration plan`);
}

export function packageProblems(base, head) {
  const problems = [];
  for (const [name, files] of base) {
    const current = head.get(name);
    if (!current) {
      problems.push(`${name} exists on the base branch and must not be renamed or removed`);
      continue;
    }
    for (const [file, content] of files) {
      if (current.get(file) !== content) problems.push(`${name}/${file} exists on the base branch and must not change`);
    }
  }
  const newest = [...base.keys()].filter((name) => PACKAGE.test(name)).sort().at(-1);
  for (const name of [...head.keys()].filter((name) => !base.has(name)).sort()) {
    if (!PACKAGE.test(name)) problems.push(`${name} is not a Prisma 8 migration package name`);
    else if (newest && name <= newest) problems.push(`${name} must sort after ${newest}, the newest migration package on the base branch`);
  }
  return problems;
}

function foldersAt(ref) {
  return execFileSync("git", ["ls-tree", "--name-only", `${ref}:${MIGRATIONS}`], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
}

function workingFolders() {
  return readdirSync(path.join(process.cwd(), MIGRATIONS), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

function listingAt(ref) {
  try {
    return execFileSync("git", ["ls-tree", "-r", "--name-only", `${ref}:${PACKAGES}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

function packagesAt(ref) {
  const listing = listingAt(ref);
  if (listing === null) return new Map();
  const packages = new Map();
  for (const file of listing.split("\n").filter(Boolean)) {
    const [name, ...rest] = file.split("/");
    if (!rest.length || name === "refs") continue;
    const files = packages.get(name) ?? new Map();
    files.set(rest.join("/"), execFileSync("git", ["show", `${ref}:${PACKAGES}/${file}`], { encoding: "utf8" }));
    packages.set(name, files);
  }
  return packages;
}

function workingPackages() {
  const root = path.join(process.cwd(), PACKAGES);
  const packages = new Map();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "refs") continue;
    const files = new Map();
    for (const file of readdirSync(path.join(root, entry.name), { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      const absolute = path.join(file.parentPath, file.name);
      files.set(path.relative(path.join(root, entry.name), absolute).split(path.sep).join("/"), readFileSync(absolute, "utf8"));
    }
    packages.set(entry.name, files);
  }
  return packages;
}

function main() {
  const ref = process.argv[2] || DEFAULT_BASE;
  const base = new Map(foldersAt(ref).filter((folder) => timestampOf(folder)).map((folder) => [
    folder,
    execFileSync("git", ["show", `${ref}:${MIGRATIONS}/${folder}/migration.sql`], { encoding: "utf8" }),
  ]));
  const head = new Map(workingFolders().map((folder) => [
    folder,
    readFileSync(path.join(MIGRATIONS, folder, "migration.sql"), "utf8"),
  ]));
  const problems = [
    ...migrationHistoryProblems(base, head),
    ...legacyFreezeProblems([...head.keys()]),
    ...packageProblems(packagesAt(ref), workingPackages()),
  ];
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  console.log(`migration order is consistent with ${ref}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
