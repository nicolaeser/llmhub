import assert from "node:assert/strict";
import { test } from "bun:test";
import { AUDIT_ARGS, auditProblems, auditReport, blockingAdvisories } from "../../scripts/audit-production.mjs";

const PICOMATCH = {
  id: 1110000,
  url: "https://github.com/advisories/GHSA-fc5q-39xc-vjpf",
  title: "picomatch vulnerable to ReDoS through single-branch repeated extglobs",
  severity: "high",
  vulnerable_versions: "<=4.0.7",
  cwe: ["CWE-1333"],
  cvss: { score: 7.5, vectorString: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H" },
};

const report = (...advisories: object[]) => ({ report: { picomatch: advisories } });

const exception = {
  advisory: "GHSA-fc5q-39xc-vjpf",
  package: "picomatch",
  range: "<=4.0.7",
  reviewBy: "2027-01-31",
  reason: "No patched release exists and only build tooling loads it with repository globs.",
};

test("the audit covers only production dependencies and reads JSON", () => {
  assert.deepEqual(AUDIT_ARGS, ["audit", "--production", "--json"]);
});

test("bun audit output with findings, a clean report, and a failed run are told apart", () => {
  const findings = JSON.stringify({ picomatch: [PICOMATCH] });
  assert.deepEqual(auditReport({ status: 1, stdout: findings, stderr: "" }), { report: { picomatch: [PICOMATCH] } });
  assert.deepEqual(auditReport({ status: 0, stdout: "{}", stderr: "" }), { report: {} });
  const failure = "\nerror: POST https://registry.npmjs.org/-/npm/v1/security/advisories/bulk - ConnectionRefused\n";
  assert.deepEqual(auditReport({ status: 1, stdout: "", stderr: failure }), {
    error: "bun audit failed: error: POST https://registry.npmjs.org/-/npm/v1/security/advisories/bulk - ConnectionRefused",
  });
  assert.match(auditReport({ status: null, stdout: findings, stderr: "" }).error ?? "", /bun audit failed/);
  assert.match(auditReport({ status: 1, stdout: "[]", stderr: "" }).error ?? "", /exit status 1/);
});

test("blocking advisories come from advisory entries, once per advisory and package", () => {
  const found = blockingAdvisories(
    report(PICOMATCH, PICOMATCH, { ...PICOMATCH, url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc", severity: "moderate" }).report,
  );
  assert.deepEqual(
    found.map((entry) => `${entry.advisory} ${entry.package} ${entry.range}`),
    ["GHSA-fc5q-39xc-vjpf picomatch <=4.0.7"],
  );
});

test("an advisory without an exception fails the audit", () => {
  assert.equal(auditProblems(report(PICOMATCH), [], "2026-11-18").length, 1);
  assert.equal(auditProblems(report({ ...PICOMATCH, severity: "critical" }), [], "2026-11-18").length, 1);
  assert.deepEqual(auditProblems(report({ ...PICOMATCH, severity: "moderate" }), [], "2026-11-18"), []);
});

test("a matching exception passes until its review date", () => {
  assert.deepEqual(auditProblems(report(PICOMATCH), [exception], "2027-01-31"), []);
  assert.match(auditProblems(report(PICOMATCH), [exception], "2027-02-01")[0], /expired on 2027-01-31/);
});

test("an exception stops covering an advisory whose range or package changed", () => {
  assert.match(
    auditProblems(report({ ...PICOMATCH, vulnerable_versions: "<4.0.8" }), [exception], "2026-11-18")[0],
    /range changed from <=4\.0\.7/,
  );
  const problems = auditProblems({ report: { micromatch: [PICOMATCH] } }, [exception], "2026-11-18");
  assert.equal(problems.length, 2);
  assert.match(problems[1], /no longer appears/);
});

test("a stale exception and a failed audit both fail", () => {
  assert.match(auditProblems({ report: {} }, [exception], "2026-11-18")[0], /remove its exception/);
  assert.match(
    auditProblems(auditReport({ status: 1, stdout: "", stderr: "error: registry unreachable" }), [], "2026-11-18")[0],
    /registry unreachable/,
  );
});
