import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, test } from "bun:test";
import { parse } from "yaml";
import { buildVersion } from "../../scripts/build-version.mjs";

type Value = string | number | boolean | null | { [key: string]: Value } | Value[];
type Step = {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
};
type Job = {
  name?: string;
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string>;
  "timeout-minutes"?: number;
  "continue-on-error"?: boolean;
  outputs?: Record<string, string>;
  env?: Record<string, string>;
  steps: Step[];
};
type Workflow = {
  on: Record<string, Record<string, string[]> | null>;
  permissions: unknown;
  concurrency: { group: string; "cancel-in-progress": string };
  jobs: Record<string, Job>;
};
type PullRequest = {
  number: number;
  created_at: string;
  head: { ref: string; sha: string; repo: { full_name: string } };
  base: { ref: string };
};
type PushRun = { created_at: string; conclusion: string | null; path?: string };
type Scenario = {
  event: string;
  ref: string;
  pullRequest?: PullRequest;
  openPulls?: PullRequest[];
  pushRuns?: PushRun[];
  runCreated?: string;
  githubFails?: boolean;
};

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const ci = parse(read(".github/workflows/ci.yml")) as Workflow;
const codeql = parse(read(".github/workflows/codeql.yml")) as Workflow;
const REPO = "example/llmhub";
const SHA = "a1b2c3d" + "0".repeat(33);
const VERIFY = ["checks", "integration", "migrations"];
const PUBLISH = ["publish-image", "publish", "scan"];
const scratch = mkdtempSync(path.join(tmpdir(), "llmhub-ci-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function evaluate(expression: string, context: Record<string, Value>): Value {
  const tokens = expression.match(/'(?:[^']|'')*'|&&|\|\||==|!=|[()!]|[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*|\d+|\S/g) ?? [];
  let index = 0;
  const truthy = (value: Value) => value !== null && value !== false && value !== "" && value !== 0;
  const same = (left: Value, right: Value) =>
    typeof left === "string" && typeof right === "string" ? left.toLowerCase() === right.toLowerCase() : left === right;
  function primary(): Value {
    const token = tokens[index++];
    if (token === undefined) throw new Error(`incomplete expression ${expression}`);
    if (token === "(") {
      const value = either();
      if (tokens[index++] !== ")") throw new Error(`unbalanced expression ${expression}`);
      return value;
    }
    if (token === "!") return !truthy(primary());
    if (token.startsWith("'")) return token.slice(1, -1).replaceAll("''", "'");
    if (token === "true" || token === "false") return token === "true";
    if (token === "null") return null;
    if (/^\d+$/.test(token)) return Number(token);
    if (!/^[A-Za-z_]/.test(token) || tokens[index] === "(") throw new Error(`unsupported token ${token} in ${expression}`);
    return token
      .split(".")
      .reduce<Value>((value, key) => (value && typeof value === "object" && !Array.isArray(value) ? (value[key] ?? null) : null), context);
  }
  function comparison(): Value {
    let left = primary();
    while (tokens[index] === "==" || tokens[index] === "!=") {
      const operator = tokens[index++];
      const equal = same(left, primary());
      left = operator === "==" ? equal : !equal;
    }
    return left;
  }
  function both(): Value {
    let left = comparison();
    while (tokens[index] === "&&") {
      index++;
      const right = comparison();
      left = truthy(left) ? right : left;
    }
    return left;
  }
  function either(): Value {
    let left = both();
    while (tokens[index] === "||") {
      index++;
      const right = both();
      left = truthy(left) ? left : right;
    }
    return left;
  }
  const value = either();
  if (index !== tokens.length) throw new Error(`unparsed expression ${expression}`);
  return value;
}

function condition(expression: string | undefined, context: Record<string, Value>) {
  if (expression === undefined) return true;
  const value = evaluate(expression.replace(/^\$\{\{\s*|\s*\}\}$/g, ""), context);
  return value !== null && value !== false && value !== "" && value !== 0;
}

function interpolate(text: string, context: Record<string, Value>) {
  return text.replace(/\$\{\{\s*(.+?)\s*\}\}/g, (_, expression: string) => {
    const value = evaluate(expression, context);
    return value === null ? "" : String(value);
  });
}

function glob(pattern: string) {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*|\*/g, (stars) => (stars === "**" ? ".*" : "[^/]*"));
  return new RegExp(`^${source}$`);
}

function triggers(workflow: Workflow, scenario: Scenario) {
  if (!(scenario.event in workflow.on)) return false;
  const filters = workflow.on[scenario.event] ?? {};
  if (scenario.event === "push") {
    const tag = scenario.ref.startsWith("refs/tags/");
    const names = tag ? filters.tags : filters.branches;
    if (!names) return !(tag ? filters.branches : filters.tags);
    return names.some((pattern) => glob(pattern).test(scenario.ref.replace(/^refs\/(?:heads|tags)\//, "")));
  }
  if (scenario.event === "pull_request") {
    const base = scenario.pullRequest?.base.ref ?? "";
    return !filters.branches || filters.branches.some((pattern) => glob(pattern).test(base));
  }
  return true;
}

function githubContext(scenario: Scenario): Record<string, Value> {
  const pr = scenario.pullRequest;
  return {
    github: {
      event_name: scenario.event,
      ref: scenario.ref,
      ref_name: pr ? `${pr.number}/merge` : scenario.ref.replace(/^refs\/(?:heads|tags)\//, ""),
      head_ref: pr ? pr.head.ref : "",
      base_ref: pr ? pr.base.ref : "",
      repository: REPO,
      repository_owner: REPO.split("/")[0]!,
      run_id: "4242",
      sha: SHA,
      token: "read-only-token",
      event: pr ? { pull_request: pr as unknown as Value } : { before: "0".repeat(40) },
    },
  };
}

function ghStub() {
  const file = path.join(scratch, "gh");
  writeFileSync(
    file,
    `#!/usr/bin/env bash
set -euo pipefail
[ "$1" = api ] || exit 64
shift
endpoint=""
program=""
fields=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --method) shift 2 ;;
    -f) fields+=("$2"); shift 2 ;;
    --jq) program="$2"; shift 2 ;;
    *) endpoint="$1"; shift ;;
  esac
done
printf '%s %s\\n' "\${endpoint}" "\${fields[*]}" >> "\${GH_CALLS}"
[ -z "\${GH_FAIL}" ] || { echo "HTTP 502: Bad Gateway" >&2; exit 1; }
case "\${endpoint}" in
  repos/*/actions/runs/*) body="\${GH_RUN}" ;;
  repos/*/pulls) body="\${GH_PULLS}" ;;
  repos/*/actions/runs) body="\${GH_PUSH_RUNS}" ;;
  *) echo "unexpected endpoint \${endpoint}" >&2; exit 65 ;;
esac
if [ -n "\${program}" ]; then jq -r "\${program}" <<<"\${body}"; else printf '%s\\n' "\${body}"; fi
`,
  );
  chmodSync(file, 0o755);
  return scratch;
}

function runGate(scenario: Scenario) {
  const step = ci.jobs.gate!.steps.find((entry) => entry.id === "decide")!;
  const context = githubContext(scenario);
  const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([key, value]) => [key, interpolate(value, context)]));
  const output = path.join(scratch, `output-${Math.random().toString(36).slice(2)}`);
  const calls = path.join(scratch, `calls-${Math.random().toString(36).slice(2)}`);
  writeFileSync(output, "");
  writeFileSync(calls, "");
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run!], {
    encoding: "utf8",
    env: {
      NODE_ENV: process.env.NODE_ENV,
      ...env,
      PATH: `${ghStub()}:${process.env.PATH}`,
      GITHUB_OUTPUT: output,
      GH_CALLS: calls,
      GH_RUN: JSON.stringify({ id: 4242, created_at: scenario.runCreated ?? "2026-12-21T10:00:05Z" }),
      GH_PULLS: JSON.stringify(scenario.openPulls ?? []),
      GH_PUSH_RUNS: JSON.stringify({
        total_count: scenario.pushRuns?.length ?? 0,
        workflow_runs: (scenario.pushRuns ?? []).map((run) => ({ path: ".github/workflows/ci.yml", ...run })),
      }),
      GH_FAIL: scenario.githubFails ? "1" : "",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const outputs = Object.fromEntries(
    readFileSync(output, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("=", 2) as [string, string]),
  );
  return { outputs, calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) };
}

function needsOf(job: Job) {
  return job.needs === undefined ? [] : [job.needs].flat();
}

function simulate(scenario: Scenario) {
  if (!triggers(ci, scenario)) return { triggered: false, jobs: [] as string[], calls: [] as string[], outputs: {} as Record<string, string> };
  const gate = runGate(scenario);
  const context = githubContext(scenario);
  const result: Record<string, "success" | "skipped"> = {};
  const pending = Object.keys(ci.jobs);
  while (pending.length) {
    const name = pending.find((candidate) => needsOf(ci.jobs[candidate]!).every((need) => need in result));
    assert.ok(name, "the job graph has a cycle or an unknown need");
    pending.splice(pending.indexOf(name), 1);
    const job = ci.jobs[name]!;
    const needs = Object.fromEntries(
      needsOf(job).map((need) => [need, { result: result[need]!, outputs: need === "gate" ? gate.outputs : {} }]),
    );
    const ready = needsOf(job).every((need) => result[need] === "success");
    result[name] = ready && condition(job.if, { ...context, needs }) ? "success" : "skipped";
  }
  return { triggered: true, jobs: Object.keys(result).filter((name) => result[name] === "success"), calls: gate.calls, outputs: gate.outputs };
}

function pullRequest(head: string, base: string, options: { fork?: boolean; created?: string } = {}): PullRequest {
  return {
    number: 17,
    created_at: options.created ?? "2026-12-21T10:00:10Z",
    head: { ref: head, sha: SHA, repo: { full_name: options.fork ? "someone/llmhub" : REPO } },
    base: { ref: base },
  };
}

function prScenario(head: string, base: string, options: { fork?: boolean; created?: string; pushRuns?: PushRun[] } = {}): Scenario {
  return { event: "pull_request", ref: "refs/pull/17/merge", pullRequest: pullRequest(head, base, options), pushRuns: options.pushRuns };
}

function jobBody(name: string) {
  return JSON.stringify(ci.jobs[name]);
}

const sorted = (names: string[]) => [...names].sort();

describe("event matrix", () => {
  const cases: [string, Scenario, string[]][] = [
    ["push to main", { event: "push", ref: "refs/heads/main" }, ["gate", ...VERIFY, ...PUBLISH]],
    ["push to development", { event: "push", ref: "refs/heads/development" }, ["gate", ...VERIFY, ...PUBLISH]],
    ["push to a feature branch", { event: "push", ref: "refs/heads/feature/ci" }, ["gate", ...VERIFY]],
    ["push to a dev branch", { event: "push", ref: "refs/heads/dev/bun-ci" }, ["gate", ...VERIFY]],
    ["push to a branch named dev", { event: "push", ref: "refs/heads/dev" }, ["gate", ...VERIFY]],
    ["push to a branch named Main", { event: "push", ref: "refs/heads/Main" }, ["gate", ...VERIFY]],
    ["push to a branch named DEVELOPMENT", { event: "push", ref: "refs/heads/DEVELOPMENT" }, ["gate", ...VERIFY]],
    ["push to main-fix", { event: "push", ref: "refs/heads/main-fix" }, ["gate", ...VERIFY]],
    ["push to development-next", { event: "push", ref: "refs/heads/development-next" }, ["gate", ...VERIFY]],
    [
      "push to a branch whose pull request was opened before the run",
      { event: "push", ref: "refs/heads/feature/ci", openPulls: [pullRequest("feature/ci", "main", { created: "2026-12-20T09:00:00Z" })] },
      ["gate"],
    ],
    [
      "push to a branch whose pull request was opened after the run",
      { event: "push", ref: "refs/heads/feature/ci", openPulls: [pullRequest("feature/ci", "main", { created: "2026-12-21T10:00:09Z" })] },
      ["gate", ...VERIFY],
    ],
    [
      "push to a branch with an open fork pull request of the same name",
      {
        event: "push",
        ref: "refs/heads/feature/ci",
        openPulls: [pullRequest("feature/ci", "main", { fork: true, created: "2026-12-20T09:00:00Z" })],
      },
      ["gate", ...VERIFY],
    ],
    [
      "push to main with an open pull request from main",
      { event: "push", ref: "refs/heads/main", openPulls: [pullRequest("main", "development", { created: "2026-12-20T09:00:00Z" })] },
      ["gate", ...VERIFY, ...PUBLISH],
    ],
    ["same-repo pull request to main", prScenario("feature/ci", "main"), ["gate", "dependencies", ...VERIFY]],
    ["same-repo pull request to development", prScenario("dev/bun-ci", "development"), ["gate", "dependencies", ...VERIFY]],
    ["same-repo pull request to another branch", prScenario("feature/child", "feature/ci"), ["gate", "dependencies", ...VERIFY]],
    [
      "same-repo pull request opened after its push run started",
      prScenario("feature/ci", "main", { pushRuns: [{ created_at: "2026-12-21T10:00:05Z", conclusion: null }] }),
      ["gate", "dependencies"],
    ],
    [
      "same-repo pull request whose earlier push run was cancelled",
      prScenario("feature/ci", "main", { pushRuns: [{ created_at: "2026-12-21T10:00:05Z", conclusion: "cancelled" }] }),
      ["gate", "dependencies", ...VERIFY],
    ],
    [
      "same-repo pull request whose push run started later",
      prScenario("feature/ci", "main", { pushRuns: [{ created_at: "2026-12-21T10:00:11Z", conclusion: "success" }] }),
      ["gate", "dependencies", ...VERIFY],
    ],
    [
      "same-repo pull request whose only earlier push run belongs to another workflow",
      prScenario("feature/ci", "main", {
        pushRuns: [{ created_at: "2026-12-21T10:00:05Z", conclusion: "success", path: ".github/workflows/codeql.yml" }],
      }),
      ["gate", "dependencies", ...VERIFY],
    ],
    [
      "same-repo pull request while the GitHub API fails",
      { ...prScenario("feature/ci", "main", { pushRuns: [{ created_at: "2026-12-21T10:00:05Z", conclusion: null }] }), githubFails: true },
      ["gate", "dependencies", ...VERIFY],
    ],
    [
      "push to a branch with an open pull request while the GitHub API fails",
      {
        event: "push",
        ref: "refs/heads/feature/ci",
        openPulls: [pullRequest("feature/ci", "main", { created: "2026-12-20T09:00:00Z" })],
        githubFails: true,
      },
      ["gate", ...VERIFY],
    ],
    ["pull request from development to main", prScenario("development", "main"), ["gate", "dependencies"]],
    ["pull request from main to development", prScenario("main", "development"), ["gate", "dependencies"]],
    ["fork pull request to main", prScenario("feature/ci", "main", { fork: true }), ["gate", "dependencies", ...VERIFY]],
    ["fork pull request from a fork branch named main", prScenario("main", "main", { fork: true }), ["gate", "dependencies", ...VERIFY]],
    [
      "fork pull request from a fork branch named development",
      prScenario("development", "development", { fork: true }),
      ["gate", "dependencies", ...VERIFY],
    ],
  ];
  for (const [label, scenario, expected] of cases) {
    test(label, () => {
      const run = simulate(scenario);
      assert.ok(run.triggered, label);
      assert.deepEqual(sorted(run.jobs), sorted(expected));
    });
  }

  test("tags and every other event never start the workflow", () => {
    for (const ref of [
      "refs/tags/v2026.12.21.a1b2c3d",
      "refs/tags/vdev2026.12.21.a1b2c3d",
      "refs/tags/main",
      "refs/tags/development",
      "refs/tags/latest",
    ]) {
      assert.equal(simulate({ event: "push", ref }).triggered, false, ref);
    }
    for (const event of [
      "workflow_dispatch",
      "schedule",
      "release",
      "pull_request_target",
      "merge_group",
      "repository_dispatch",
      "workflow_run",
      "workflow_call",
      "create",
      "delete",
      "registry_package",
    ]) {
      assert.equal(simulate({ event, ref: "refs/heads/main" }).triggered, false, event);
    }
    assert.deepEqual(Object.keys(ci.on).sort(), ["pull_request", "push"]);
    assert.deepEqual(ci.on.push, { branches: ["**"] });
    assert.equal(ci.on.pull_request, null);
  });

  test("a commit pushed to a branch and opened as a pull request is verified by exactly one run", () => {
    const run = "2026-12-21T10:00:05Z";
    for (const [opened, expectedPush, expectedPull] of [
      ["2026-12-21T10:00:04Z", false, true],
      ["2026-12-21T10:00:06Z", true, false],
      ["2026-12-21T10:00:05Z", true, true],
    ] as const) {
      const pr = pullRequest("feature/ci", "main", { created: opened });
      const push = simulate({ event: "push", ref: "refs/heads/feature/ci", runCreated: run, openPulls: [pr] });
      const pull = simulate({
        event: "pull_request",
        ref: "refs/pull/17/merge",
        pullRequest: pr,
        pushRuns: [{ created_at: run, conclusion: null }],
      });
      assert.equal(push.jobs.includes("checks"), expectedPush, `push run, pull request opened ${opened}`);
      assert.equal(pull.jobs.includes("checks"), expectedPull, `pull request run, opened ${opened}`);
    }
  });

  test("the gate asks GitHub only about same-repo branches and the exact commit", () => {
    assert.deepEqual(simulate({ event: "push", ref: "refs/heads/main" }).calls, []);
    assert.deepEqual(simulate(prScenario("feature/ci", "main", { fork: true })).calls, []);
    assert.deepEqual(simulate(prScenario("development", "main")).calls, []);
    assert.deepEqual(simulate({ event: "push", ref: "refs/heads/feature/ci" }).calls, [
      `repos/${REPO}/actions/runs/4242 `,
      `repos/${REPO}/pulls state=open head=example:feature/ci`,
    ]);
    assert.deepEqual(simulate(prScenario("feature/ci", "main")).calls, [
      `repos/${REPO}/actions/runs event=push branch=feature/ci head_sha=${SHA}`,
    ]);
    assert.deepEqual(simulate({ event: "push", ref: "refs/heads/Main" }).outputs, { verify: "true", publish: "false" });
  });
});

describe("publishing", () => {
  const publishCondition =
    "needs.gate.outputs.publish == 'true' && github.event_name == 'push' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/development')";

  test("publish jobs need every verify job and repeat the release branch guard", () => {
    const closure = (name: string): string[] => needsOf(ci.jobs[name]!).flatMap((need) => [need, ...closure(need)]);
    for (const name of PUBLISH) {
      assert.equal(ci.jobs[name]!.if, publishCondition, name);
      assert.ok(closure(name).includes("gate"), name);
      for (const verify of VERIFY) assert.ok(closure(name).includes(verify), `${name} needs ${verify}`);
    }
    const version = ci.jobs.checks!.steps.find((step) => step.id === "version")!;
    assert.equal(version.if, publishCondition);
  });

  test("each release branch publishes exactly one rolling tag and nothing else carries a tag", () => {
    assert.equal(buildVersion("main", SHA, "2026-12-21").imageTag, "latest");
    assert.equal(buildVersion("development", SHA, "2026-12-21").imageTag, "dev");
    for (const branch of ["Main", "feature/ci", "dev", "latest"]) assert.throws(() => buildVersion(branch, SHA, "2026-12-21"));
    const workflows = readdirSync(path.join(root, ".github/workflows"))
      .map((name) => read(`.github/workflows/${name}`))
      .join("\n");
    assert.deepEqual(workflows.match(/docker\s+(?:push|tag)\b|imagetools create|build-push-action/g), [
      "build-push-action",
      "imagetools create",
    ]);
    const build = ci.jobs["publish-image"]!.steps.find((step) => step.id === "build")!.with!;
    assert.equal(build.tags, undefined);
    assert.equal(build.push, undefined);
    assert.equal(build.outputs, "type=image,name=${{ env.IMAGE }},push-by-digest=true,name-canonical=true,push=true");
    assert.equal(ci.jobs.publish!.env!.IMAGE_TAG, "${{ needs.checks.outputs.image_tag }}");
  });

  test("the manifest step refuses any tag but dev from development and latest from main", () => {
    const step = ci.jobs.publish!.steps.find((entry) => entry.id === "manifest")!;
    const digests = mkdtempSync(path.join(scratch, "digests-"));
    for (const digest of ["a", "b"]) writeFileSync(path.join(digests, digest.repeat(64)), "");
    const bin = mkdtempSync(path.join(scratch, "bin-"));
    writeFileSync(
      path.join(bin, "docker"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "\${DOCKER_CALLS}"
while [ "$#" -gt 0 ]; do
  if [ "$1" = --metadata-file ]; then printf '{"containerimage.descriptor":{"digest":"sha256:%s"}}' "$(printf 'c%.0s' {1..64})" > "$2"; fi
  shift
done
`,
    );
    chmodSync(path.join(bin, "docker"), 0o755);
    const attempt = (event: string, ref: string, tag: string) => {
      const calls = path.join(scratch, `docker-${Math.random().toString(36).slice(2)}`);
      writeFileSync(calls, "");
      const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run!], {
        cwd: digests,
        encoding: "utf8",
        env: {
          NODE_ENV: process.env.NODE_ENV,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_EVENT_NAME: event,
          GITHUB_REF: ref,
          IMAGE_TAG: tag,
          IMAGE: "ghcr.io/example/llmhub",
          RUNNER_TEMP: scratch,
          GITHUB_OUTPUT: path.join(scratch, "manifest-output"),
          DOCKER_CALLS: calls,
        },
      });
      return { status: result.status, calls: readFileSync(calls, "utf8").trim() };
    };
    const latest = attempt("push", "refs/heads/main", "latest");
    assert.equal(latest.status, 0);
    assert.match(
      latest.calls,
      /^buildx imagetools create --tag ghcr\.io\/example\/llmhub:latest --metadata-file \S+ ghcr\.io\/example\/llmhub@sha256:a{64} ghcr\.io\/example\/llmhub@sha256:b{64}$/,
    );
    assert.equal(attempt("push", "refs/heads/development", "dev").status, 0);
    for (const [event, ref, tag] of [
      ["push", "refs/heads/main", "dev"],
      ["push", "refs/heads/development", "latest"],
      ["push", "refs/heads/Main", "latest"],
      ["push", "refs/heads/feature/ci", "latest"],
      ["push", "refs/tags/v2026.12.21.a1b2c3d", "latest"],
      ["pull_request", "refs/pull/17/merge", "latest"],
      ["workflow_dispatch", "refs/heads/main", "latest"],
      ["push", "refs/heads/main", "v2026.12.21.a1b2c3d"],
    ]) {
      const refused = attempt(event!, ref!, tag!);
      assert.equal(refused.status, 1, `${event} ${ref} ${tag}`);
      assert.equal(refused.calls, "", `${event} ${ref} ${tag}`);
    }
  });

  test("verify jobs never build, log in to, or push to a registry", () => {
    for (const name of ["gate", "dependencies", ...VERIFY]) {
      assert.doesNotMatch(jobBody(name), /docker|bun run build|next build|ghcr\.io|imagetools|cosign/i, name);
    }
  });
});

describe("permissions and secrets", () => {
  test("workflows start without permissions and never use pull_request_target", () => {
    for (const name of readdirSync(path.join(root, ".github/workflows"))) {
      const source = read(`.github/workflows/${name}`);
      assert.doesNotMatch(source, /pull_request_target|secrets: inherit/, name);
      const workflow = parse(source);
      for (const event of ["pull_request_target", "workflow_run", "workflow_dispatch", "repository_dispatch", "release", "merge_group"]) {
        assert.ok(!(event in workflow.on), `${name} starts on ${event}`);
      }
      assert.deepEqual(workflow.permissions, {}, name);
    }
  });

  test("every job declares its permissions and a timeout, and only publish jobs write", () => {
    const writes: Record<string, string[]> = {};
    for (const [workflow, jobs] of [
      ["ci", ci.jobs],
      ["codeql", codeql.jobs],
    ] as const) {
      for (const [name, job] of Object.entries(jobs)) {
        assert.ok(job.permissions, `${workflow}.${name} permissions`);
        assert.ok(Number(job["timeout-minutes"]) > 0, `${workflow}.${name} timeout`);
        const scopes = Object.entries(job.permissions)
          .filter(([, level]) => level === "write")
          .map(([scope]) => scope)
          .sort();
        if (scopes.length) writes[`${workflow}.${name}`] = scopes;
      }
    }
    assert.deepEqual(writes, {
      "ci.publish-image": ["packages"],
      "ci.publish": ["attestations", "contents", "id-token", "packages"],
      "ci.scan": ["security-events"],
      "codeql.analyze": ["security-events"],
    });
  });

  test("no job that can run for a pull request references a secret", () => {
    const scenarios = [
      prScenario("feature/ci", "main"),
      prScenario("feature/ci", "main", { fork: true }),
      prScenario("development", "main"),
      prScenario("main", "main", { fork: true }),
    ];
    const reachable = new Set(scenarios.flatMap((scenario) => simulate(scenario).jobs));
    for (const name of Object.keys(ci.jobs)) {
      if (ci.jobs[name]!.if !== undefined && /github\.event_name == 'push'/.test(ci.jobs[name]!.if!)) continue;
      reachable.add(name);
    }
    for (const name of reachable) assert.doesNotMatch(jobBody(name), /secrets\./, name);
    assert.ok(reachable.has("gate") && reachable.has("checks"));
    for (const name of PUBLISH) assert.ok(!reachable.has(name), name);
    const secretJobs = Object.keys(ci.jobs).filter((name) => jobBody(name).includes("ANTIGRAVITY_CLIENT_SECRET"));
    assert.deepEqual(secretJobs, ["publish-image"]);
    assert.match(jobBody("publish-image"), /"secrets":"antigravity_client_secret=\$\{\{ secrets\.ANTIGRAVITY_CLIENT_SECRET \}\}\\n"/);
    assert.equal(ci.jobs.gate!.steps[0]!.env!.GH_TOKEN, "${{ github.token }}");
  });

  test("the gate passes event values through the environment, never into the script", () => {
    const script = ci.jobs.gate!.steps.find((step) => step.id === "decide")!.run!;
    assert.doesNotMatch(script, /\$\{\{/);
    for (const job of Object.values(ci.jobs)) {
      for (const step of job.steps) {
        if (step.run) assert.doesNotMatch(step.run, /\$\{\{\s*github\.(?:event|head_ref)/, step.name ?? step.run.slice(0, 40));
      }
    }
  });

  test("checkouts keep no credentials", () => {
    for (const [name, job] of Object.entries({ ...ci.jobs, ...codeql.jobs })) {
      for (const step of job.steps.filter((entry) => entry.uses?.startsWith("actions/checkout@"))) {
        assert.equal(String(step.with?.["persist-credentials"]), "false", name);
      }
    }
  });
});

describe("runs", () => {
  test("verification runs cancel superseded runs while release runs queue", () => {
    const concurrency = (scenario: Scenario) => ({
      group: interpolate(ci.concurrency.group, githubContext(scenario)),
      cancel: condition(ci.concurrency["cancel-in-progress"], githubContext(scenario)),
    });
    assert.deepEqual(concurrency({ event: "push", ref: "refs/heads/main" }), { group: "ci-push-refs/heads/main", cancel: false });
    assert.deepEqual(concurrency({ event: "push", ref: "refs/heads/development" }), { group: "ci-push-refs/heads/development", cancel: false });
    assert.deepEqual(concurrency({ event: "push", ref: "refs/heads/feature/ci" }), { group: "ci-push-refs/heads/feature/ci", cancel: true });
    assert.deepEqual(concurrency(prScenario("development", "main")), { group: "ci-pull_request-17", cancel: true });
  });

  test("CI installs the Bun release of packageManager from a pinned action and installs dependencies from the lockfile with a cache", () => {
    const pkg = JSON.parse(read("package.json"));
    const bunMajor = /^bun@(\d+)\.\d+\.\d+$/.exec(pkg.packageManager)?.[1];
    assert.ok(bunMajor);
    const froms = [...read("Dockerfile").matchAll(/^FROM (\S+)/gm)].map((match) => match[1]).filter((image) => image!.includes("/"));
    assert.deepEqual([...new Set(froms)], [`oven/bun:${bunMajor}-alpine`]);
    for (const [name, job] of Object.entries(ci.jobs)) {
      const commands = job.steps.map((step) => step.run ?? "").join("\n");
      const bun = job.steps.filter((step) => step.uses?.startsWith("oven-sh/setup-bun@"));
      if (!/\bbun\b/.test(commands)) continue;
      assert.equal(bun.length, 1, name);
      assert.match(bun[0]!.uses!, /^oven-sh\/setup-bun@[0-9a-f]{40}$/);
      assert.deepEqual(bun[0]!.with, { "bun-version-file": "package.json" }, name);
      if (!/bun install/.test(commands)) continue;
      assert.match(commands, /^bun install --frozen-lockfile$/m, name);
      const cacheStep = job.steps.findIndex((step) => step.uses?.startsWith("actions/cache@"));
      const install = job.steps.findIndex((step) => step.run === "bun install --frozen-lockfile");
      assert.ok(cacheStep >= 0 && cacheStep < install, `${name} restores the Bun cache before installing`);
      assert.equal(job.steps[cacheStep]!.with!.path, "~/.bun/install/cache");
      assert.match(job.steps[cacheStep]!.with!.key!, /hashFiles\('bun\.lock'\)/);
    }
  });

  test("container images follow rolling tags so base image fixes arrive without a repository change", () => {
    const files = [
      ...readdirSync(path.join(root, ".github"), { recursive: true }).map((name) => `.github/${name}`),
      ...readdirSync(root).filter((name) => /^docker-compose.*\.ya?ml$|^Dockerfile$/.test(name)),
      ...readdirSync(path.join(root, "scripts"), { recursive: true }).map((name) => `scripts/${name}`),
    ].filter((name) => /\.(?:ya?ml|json|sh|mjs|ts)$|Dockerfile$/.test(name));
    const references: string[] = [];
    for (const name of files) {
      const source = read(name);
      for (const [reference] of source.matchAll(/\b[a-z0-9][\w.-]*(?:\/[\w.-]+)*(?::[\w.-]+)?@sha256:[0-9a-f]{64}\b/g))
        references.push(`${name}: ${reference}`);
      for (const [reference, tag] of source.matchAll(
        /(?:^FROM\s+|\bimage:\s*["']?|["'`\s])((?:[a-z0-9.-]+\/)*[a-z0-9][\w.-]*:(v?\d+\.\d+\.\d+[\w.-]*))/gm,
      )) {
        if (tag) references.push(`${name}: ${reference.trim()}`);
      }
    }
    assert.deepEqual(references, []);
    assert.equal(String(ci.jobs["publish-image"]!.steps.find((step) => step.id === "build")!.with!.pull), "true");
    for (const service of ["integration", "migrations"]) {
      const job = ci.jobs[service] as unknown as { services: { postgres: { image: string } } };
      assert.match(job.services.postgres.image, /^postgres:\d+-alpine$/);
    }
  });

  test("workflows run only Bun, never an installed Node.js or npm", () => {
    const pkg = JSON.parse(read("package.json"));
    for (const name of readdirSync(path.join(root, ".github/workflows"))) {
      const source = read(`.github/workflows/${name}`);
      assert.doesNotMatch(source, /setup-node|NODE_VERSION|NODE_OPTIONS|\bnpm\b|\bnpx\b|\bnode\s+\S/, name);
    }
    for (const job of Object.values(ci.jobs)) {
      for (const step of job.steps) {
        for (const [, script] of (step.run ?? "").matchAll(/\bbun run (\S+)/g)) assert.ok(pkg.scripts[script!], script);
        for (const [, file] of (step.run ?? "").matchAll(/\bbun (scripts\/\S+)/g)) assert.ok(read(file!).length > 0, file);
      }
    }
  });

  test("CI keeps every quality and security check", () => {
    const commands = (name: string) => ci.jobs[name]!.steps.map((step) => step.run ?? step.uses ?? "").join("\n");
    for (const command of [
      "bun run check",
      "bun run format:check",
      "bun scripts/audit-production.mjs",
      "bun run typecheck",
      "bun run lint",
      "bun run test",
    ]) {
      assert.ok(commands("checks").includes(command), command);
    }
    for (const command of [
      'bun run migrations:check "${base}"',
      "bun run db:migrate",
      "bun --bun prisma migration check",
      "bun --bun prisma db verify --strict",
      "bun run test:integration",
    ]) {
      assert.ok(commands("integration").includes(command), command);
    }
    assert.ok(commands("migrations").includes("bun run test:migrations"));
    for (const name of ["integration", "migrations"])
      assert.equal((ci.jobs[name] as unknown as { services: { postgres: { image: string } } }).services.postgres.image, "postgres:18-alpine");
    assert.match(commands("dependencies"), /actions\/dependency-review-action@v\d/);
    assert.equal(ci.jobs.dependencies!.if, "github.event_name == 'pull_request'");
    const image = commands("publish-image");
    assert.ok(image.indexOf("scripts/smoke-image.sh") > image.indexOf("docker/build-push-action@"));
    assert.ok(image.indexOf("aquasecurity/trivy-action@") > image.indexOf("scripts/smoke-image.sh"));
    assert.ok(image.indexOf("actions/upload-artifact@") > image.indexOf("aquasecurity/trivy-action@"));
    const scan = ci.jobs["publish-image"]!.steps.find((step) => step.name === "Scan image")!.with!;
    assert.deepEqual([scan.severity, String(scan["ignore-unfixed"]), scan["exit-code"]], ["HIGH,CRITICAL", "true", "1"]);
  });

  test("CodeQL analyzes pushes, pull requests, and the weekly schedule without gating or publishing", () => {
    assert.deepEqual(Object.keys(codeql.on).sort(), ["pull_request", "push", "schedule"]);
    const analyze = codeql.jobs.analyze!;
    const runs = (scenario: Scenario) => triggers(codeql, scenario) && condition(analyze.if, githubContext(scenario));
    assert.ok(runs({ event: "push", ref: "refs/heads/main" }));
    assert.ok(runs({ event: "push", ref: "refs/heads/development" }));
    assert.ok(!runs({ event: "push", ref: "refs/heads/feature/ci" }));
    assert.ok(runs({ event: "schedule", ref: "refs/heads/main" }));
    assert.ok(runs(prScenario("feature/ci", "main")));
    assert.ok(runs(prScenario("main", "main", { fork: true })));
    assert.ok(!runs(prScenario("development", "main")));
    assert.ok(!runs({ event: "push", ref: "refs/tags/v2026.12.21.a1b2c3d" }));
    assert.doesNotMatch(JSON.stringify(codeql), /packages|contents": "write|docker|secrets\./);
    assert.ok(!PUBLISH.some((name) => needsOf(ci.jobs[name]!).includes("analyze")));
  });
});
