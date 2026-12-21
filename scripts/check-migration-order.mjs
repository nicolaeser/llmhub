#!/usr/bin/env bun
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
export const FINAL_LEGACY_MIGRATION = "20261202103933_drop_mcp_legacy_access";
export const RELEASE_CANDIDATE_REHASH = new Map([
  ["9da3fe52243c6228d18f3c8be4a6dc5b796d44e9ed7b2963ed810486d89808aa", "fd2b9fad942770808c1e51f70f9d5ecc111d97830c41b0b337e328f765e07474"],
  ["1faf91aaaf6334e8220dff47daba46271666406888a747a57d1e9148940accb1", "b1b79a0315fd21f44c71d1422027db8d2b718179ba04bb3b1cd86422aec461ea"],
  ["43b1f0ce29223733c6d614b00257ab2105e49437d606548d9038c326dc32ff6c", "2d7251d0fa455ef794a287f93eeae24adee6e00b0220a50a0b9cc372a1cf06ac"],
  ["bbdce26447d0cd5c926b024ebf8647e17c77cae873504172c23b5782297538a0", "588ebc92f6758ac374b9ad982d93bf6eedc8e2ed38d87e130fb8ee5da9a7f036"],
  ["6aa1e33c5b27e9bc24880f3913843230522ec931c8c340a55679cb989f32fa72", "a2cc72af167510004f16ae1ae6fc34ddb4517f3f051efb25942add16e456c139"],
  ["00fdc137457c9e02377630e95e577d07aadb5dbb4293570c8d91b546746ece35", "2b721ba6dfe4422797886f2c702526a8b740d73127b3f3205f9cc24263f0099f"],
  ["716a29e26100c28f462ae8e38f9d19142bd8009f642d80960e825df96e3e251e", "c338005e1e5b3ba2b39558131ba2a97ec8a4260f8d898e34650a2d36038a6249"],
]);
const DERIVED_RECORD_FIELDS = new Set(["formatVersion", "migrationHash"]);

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

function rehashed(content) {
  let result = content;
  for (const [before, after] of RELEASE_CANDIDATE_REHASH) result = result.replaceAll(before, after);
  return result;
}

function recordWithoutDerivedFields(content) {
  return JSON.stringify(Object.entries(JSON.parse(content)).filter(([key]) => !DERIVED_RECORD_FIELDS.has(key)));
}

export function packageFileUnchanged(file, before, after) {
  if (after === before) return true;
  const moved = rehashed(before);
  if (moved === before) return false;
  if (after === moved) return true;
  if (file !== "migration.json") return false;
  try {
    return recordWithoutDerivedFields(moved) === recordWithoutDerivedFields(after);
  } catch {
    return false;
  }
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
      const now = current.get(file);
      if (now === undefined || !packageFileUnchanged(file, content, now))
        problems.push(`${name}/${file} exists on the base branch and must not change`);
    }
  }
  const newest = [...base.keys()]
    .filter((name) => PACKAGE.test(name))
    .sort()
    .at(-1);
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
    return execFileSync("git", ["ls-tree", "-r", "--name-only", `${ref}:${PACKAGES}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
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
  const base = new Map(
    foldersAt(ref)
      .filter((folder) => timestampOf(folder))
      .map((folder) => [folder, execFileSync("git", ["show", `${ref}:${MIGRATIONS}/${folder}/migration.sql`], { encoding: "utf8" })]),
  );
  const head = new Map(workingFolders().map((folder) => [folder, readFileSync(path.join(MIGRATIONS, folder, "migration.sql"), "utf8")]));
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
