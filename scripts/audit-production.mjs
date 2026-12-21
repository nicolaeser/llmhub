#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const EXCEPTIONS = ".github/audit-exceptions.json";
const BLOCKING = new Set(["high", "critical"]);
export const AUDIT_ARGS = ["audit", "--production", "--json"];

function advisoryId(url) {
  return /GHSA(?:-[0-9a-z]{4}){3}$/i.exec(url ?? "")?.[0] ?? url ?? "unknown advisory";
}

function parsedJsonOrNull(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function auditReport({ status, stdout, stderr }) {
  const report = parsedJsonOrNull(stdout);
  if ((status === 0 || status === 1) && report && typeof report === "object" && !Array.isArray(report)) return { report };
  const reason =
    String(stderr ?? "")
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean) ?? `exit status ${status}`;
  return { error: `bun audit failed: ${reason}` };
}

export function blockingAdvisories(report) {
  const found = new Map();
  for (const [name, advisories] of Object.entries(report)) {
    for (const advisory of Array.isArray(advisories) ? advisories : []) {
      if (!BLOCKING.has(advisory?.severity)) continue;
      const id = advisoryId(advisory.url);
      found.set(`${id} ${name}`, {
        advisory: id,
        package: name,
        range: advisory.vulnerable_versions,
        severity: advisory.severity,
        title: advisory.title,
      });
    }
  }
  return [...found.values()];
}

export function auditProblems(audit, exceptions, today) {
  if (audit.error) return [audit.error];
  const used = new Set();
  const problems = [];
  for (const finding of blockingAdvisories(audit.report)) {
    const exception = exceptions.find((entry) => entry.advisory === finding.advisory && entry.package === finding.package);
    const label = `${finding.severity} ${finding.advisory} in ${finding.package} ${finding.range}: ${finding.title}`;
    if (!exception) {
      problems.push(label);
      continue;
    }
    used.add(exception);
    if (exception.range !== finding.range) {
      problems.push(`${label} (the advisory range changed from ${exception.range}, so a fix may exist; update or drop the exception)`);
    } else if (exception.reviewBy < today) {
      problems.push(`${label} (the exception expired on ${exception.reviewBy}; review it again)`);
    }
  }
  for (const exception of exceptions) {
    if (!used.has(exception)) problems.push(`${exception.advisory} in ${exception.package} no longer appears; remove its exception`);
  }
  return problems;
}

function main() {
  const bun = process.versions.bun ? process.execPath : "bun";
  const result = spawnSync(bun, AUDIT_ARGS, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  const exceptions = JSON.parse(readFileSync(path.join(process.cwd(), EXCEPTIONS), "utf8"));
  const problems = auditProblems(auditReport(result), exceptions, new Date().toISOString().slice(0, 10));
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  const accepted = exceptions.map((entry) => `${entry.advisory} (${entry.package})`).join(", ");
  console.log(accepted ? `no unreviewed high or critical advisories; accepted: ${accepted}` : "no high or critical advisories");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
