import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { KEEPER_COMMAND, KEEPER_MODE_ENV, MIGRATE_COMMAND, SEPARATE_KEEPER, SERVER_COMMAND } from "../../scripts/start.mjs";
import { stopSeconds } from "../../scripts/updater/container-config.mjs";
import { STARTUP_STATUS_PATH } from "../../scripts/updater/startup.mjs";
import { BACKBONE_FILE, DEFAULT_REVISION } from "../../scripts/redactor/model-files.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

function file(relativePath: string) {
  return readFile(path.join(root, relativePath), "utf8");
}

async function routeFiles(dir: string): Promise<string[]> {
  const entries = await readdir(path.join(root, dir), { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const relative = path.join(dir, entry.name);
      if (entry.isDirectory()) return routeFiles(relative);
      return Promise.resolve(entry.name === "route.ts" ? [relative] : []);
    }),
  );
  return nested.flat();
}

function composeServices(source: string): Map<string, string> {
  const section = source.slice(source.indexOf("\nservices:\n") + "\nservices:\n".length);
  const next = section.search(/^[a-z]/m);
  const services = `\n${next < 0 ? section : section.slice(0, next)}`;
  return new Map([...services.matchAll(/^ {2}([a-z][a-z-]*):\n((?: {4}.*\n|\n)*)/gm)].map((match) => [match[1], match[2]]));
}

test("next emits the standalone server the image runs", async () => {
  const config = await file("next.config.ts");
  assert.match(config, /output: "standalone"/);
});

test("the standalone trace carries the PDF fonts with their licenses to both export routes", async () => {
  const config = await file("next.config.ts");
  assert.match(config, /"\/internal-api\/usage\/export": \["\.\/src\/lib\/export\/fonts\/\*"\]/);
  assert.match(config, /"\/internal-api\/logs\/\\\\\[id\\\\\]\/export": \["\.\/src\/lib\/export\/fonts\/\*"\]/);
  const fonts = (await readdir(path.join(root, "src/lib/export/fonts"))).sort();
  assert.deepEqual(fonts, [
    "Geist-Bold.ttf.br",
    "Geist-BoldItalic.ttf.br",
    "Geist-Italic.ttf.br",
    "Geist-Regular.ttf.br",
    "GeistMono-Regular.ttf.br",
    "NotoSans-Bold.ttf.br",
    "NotoSans-Regular.ttf.br",
    "NotoSansKR-Regular.ttf.br",
    "NotoSansSC-Regular.ttf.br",
    "OFL-Geist.txt",
    "OFL-NotoSans.txt",
    "OFL-NotoSansCJK.txt",
  ]);
  for (const license of fonts.filter((name) => name.endsWith(".txt"))) {
    assert.match(await file(`src/lib/export/fonts/${license}`), /SIL Open Font License, Version 1\.1/);
  }
});

test("every stage builds on the rolling Alpine tag of the packageManager's Bun major", async () => {
  const [dockerfile, pkg] = await Promise.all([file("Dockerfile"), file("package.json")]);
  const froms = [...dockerfile.matchAll(/^FROM (\S+) AS (\S+)$/gm)];
  assert.deepEqual(
    froms.map((match) => match[2]),
    ["base", "deps", "prismacli", "builder", "runner"],
  );
  const major = /^bun@(\d+)\.\d+\.\d+$/.exec(JSON.parse(pkg).packageManager)?.[1];
  assert.ok(major);
  assert.equal(froms[0][1], `oven/bun:${major}-alpine`, "a major tag picks up Bun and Alpine security releases on every build");
  assert.doesNotMatch(dockerfile, /@sha256:|^FROM \S+:\d+\.\d+/m);
  for (const [, image, stage] of froms.slice(1)) assert.equal(image, stage === "builder" ? "deps" : "base");
  assert.doesNotMatch(dockerfile, /apk add (?!--no-cache postgresql18-client\n)|apt-get|dumb-init|\bnode:\d|\bnpm\b|\bnpx\b|NODE_OPTIONS/);
});

test("the runner applies pending Alpine updates on every build", async () => {
  const dockerfile = await file("Dockerfile");
  const start = dockerfile.indexOf("AS runner");
  const runner = dockerfile.slice(start);
  assert.doesNotMatch(dockerfile.slice(0, start), /\bapk\b/);
  const step = runner.indexOf("RUN apk upgrade --no-cache\n");
  assert.ok(step > runner.indexOf("ENV BUILD_ID=${BUILD_ID}"), "re-run on every build so a cached layer never skips an Alpine fix");
  assert.ok(step < runner.indexOf("USER node"), "run by root");
  const client = runner.indexOf("RUN apk add --no-cache postgresql18-client\n");
  assert.ok(client > step && client < runner.indexOf("USER node"), "the client comes from the updated package index");
  assert.equal(dockerfile.match(/\bapk\b/g)?.length, 2);
});

test("the runner only carries runtime files and runs as the node user with node resolving to Bun", async () => {
  const dockerfile = await file("Dockerfile");
  const runner = dockerfile.slice(dockerfile.indexOf("AS runner"));
  assert.match(runner, /COPY --from=prismacli .*\/pc\/node_modules \.\/node_modules/);
  assert.match(runner, /COPY --from=builder .*\.next\/standalone/);
  assert.match(runner, /COPY --from=builder --chown=node:node \/app\/\.next\/static \.\/\.next\/static/);
  assert.match(runner, /COPY --from=builder --chown=node:node \/app\/public \.\/public/);
  assert.doesNotMatch(runner, /COPY --from=deps|bun install|COPY \. /);
  assert.match(
    runner,
    /RUN deluser --remove-home bun \\\n {2}&& addgroup -g 1000 node \\\n {2}&& adduser -u 1000 -G node -h \/home\/node -s \/bin\/sh -D node \\\n {2}&& ln -s bun \/usr\/local\/bin\/node \\\n/,
  );
  assert.ok(STARTUP_STATUS_PATH.startsWith("/home/node/"), "older updaters read the startup status below the node user's home");
  assert.match(runner, /^USER node$/m);
  assert.match(runner, /HEALTHCHECK[^\n]*\\\n {2}CMD \["bun", "-e", "fetch\('http:\/\/127\.0\.0\.1:3000\/internal-api\/health'\)/);
});

test("the Prisma CLI stage keeps the project overrides and fetches only the Prisma engines", async () => {
  const dockerfile = await file("Dockerfile");
  const stage = dockerfile.slice(dockerfile.indexOf("AS prismacli"), dockerfile.indexOf("AS builder"));
  assert.match(stage, /overrides: pkg\.overrides, trustedDependencies: \["prisma", "@prisma\/engines"\]/);
  assert.match(stage, /&& bun install --no-save \\\n {2}&& bun node_modules\/@prisma\/prisma7\/build\/prisma7\.js --version\n/);
});

test("installation runs no project hooks and the builder emits the contract with the schema", async () => {
  const [dockerfile, pkg] = await Promise.all([file("Dockerfile"), file("package.json")]);
  const { scripts, trustedDependencies } = JSON.parse(pkg);
  for (const hook of ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"]) {
    assert.equal(scripts[hook], undefined, hook);
  }
  assert.deepEqual(trustedDependencies, []);
  assert.equal(scripts["db:generate"], "bun --bun prisma contract emit");
  const deps = dockerfile.slice(dockerfile.indexOf("AS deps"), dockerfile.indexOf("AS prismacli"));
  assert.match(deps, /COPY package\.json bun\.lock bunfig\.toml \.\/\n/);
  assert.match(deps, /bun install --frozen-lockfile --ignore-scripts\n/);
  const builder = dockerfile.slice(dockerfile.indexOf("AS builder"), dockerfile.indexOf("AS runner"));
  assert.doesNotMatch(builder, /COPY \. |COPY --from=deps/);
  assert.match(builder, /COPY prisma\.config\.ts \.\/\nCOPY prisma\/schema \.\/prisma\/schema\nRUN bun run db:generate\n/);
  assert.ok(builder.indexOf("COPY src ./src") > builder.indexOf("RUN bun run db:generate"));
  assert.ok(builder.indexOf("bun run build") > builder.indexOf("COPY src ./src"));
});

test("CI bakes the release version into the image as BUILD_ID", async () => {
  const dockerfile = await file("Dockerfile");
  const runner = dockerfile.slice(dockerfile.indexOf("AS runner"));
  assert.match(runner, /ARG BUILD_ID=development\nENV BUILD_ID=\$\{BUILD_ID\}/);
  const ci = await file(".github/workflows/ci.yml");
  assert.match(ci, /run: bun scripts\/build-version\.mjs/);
  assert.doesNotMatch(ci, /date -u/);
  assert.match(ci, /BUILD_ID: \$\{\{ needs\.checks\.outputs\.version \}\}/);
  assert.match(ci, /build-args: \|\n {12}BUILD_ID=\$\{\{ env\.BUILD_ID \}\}/);
  assert.deepEqual((await readdir(path.join(root, ".github/workflows"))).sort(), ["ci.yml", "codeql.yml"]);
});

test("the Google OAuth client secret enters the image only as a BuildKit secret", async () => {
  const dockerfile = await file("Dockerfile");
  const runner = dockerfile.slice(dockerfile.indexOf("AS runner"));
  const step = runner.indexOf("RUN --mount=type=secret,id=antigravity_client_secret,required=false");
  assert.ok(step > runner.indexOf("ENV BUILD_ID=${BUILD_ID}"), "re-run on every build because secrets are not in the cache key");
  assert.ok(step < runner.indexOf("USER node"), "written by root");
  assert.match(
    runner,
    /if \[ -s \/run\/secrets\/antigravity_client_secret \]; then \\\n {6}install -o root -g node -m 0440 \/run\/secrets\/antigravity_client_secret antigravity-client-secret; \\\n {4}fi\n/,
  );
  assert.equal(dockerfile.match(/antigravity_client_secret/g)?.length, 3);
  assert.doesNotMatch(dockerfile, /^(?:ARG|ENV)\b.*antigravity/im);

  const ci = await file(".github/workflows/ci.yml");
  assert.deepEqual(
    ci
      .split("\n")
      .filter((line) => /antigravity/i.test(line))
      .map((line) => line.trim()),
    ["antigravity_client_secret=${{ secrets.ANTIGRAVITY_CLIENT_SECRET }}"],
  );
  assert.match(ci, /secrets: \|\n {12}antigravity_client_secret=\$\{\{ secrets\.ANTIGRAVITY_CLIENT_SECRET \}\}\n/);
  assert.doesNotMatch(ci.slice(ci.indexOf("build-args:"), ci.indexOf("secrets: |")), /antigravity/i);
  assert.doesNotMatch(ci, /secrets: inherit/);

  const [gitignore, dockerignore] = await Promise.all([file(".gitignore"), file(".dockerignore")]);
  assert.ok(gitignore.split("\n").includes("/antigravity-client-secret"));
  assert.ok(dockerignore.split("\n").includes("antigravity-client-secret"));
});

test("only the publish jobs of release pushes may write to the registry", async () => {
  const ci = await file(".github/workflows/ci.yml");
  const { jobs } = parse(ci);
  const writers = Object.entries(jobs as Record<string, { permissions: Record<string, string> }>)
    .filter(([, job]) => Object.values(job.permissions).includes("write"))
    .map(([name]) => name);
  assert.deepEqual(writers, ["publish-image", "publish", "scan"]);
  assert.match(ci, /^permissions: \{\}$/m);
  const build = jobs["publish-image"].steps.find((step: { id?: string }) => step.id === "build");
  assert.equal(build.with.outputs, "type=image,name=${{ env.IMAGE }},push-by-digest=true,name-canonical=true,push=true");
  assert.match(
    ci,
    /cancel-in-progress: \$\{\{ github\.event_name != 'push' \|\| \(github\.ref != 'refs\/heads\/main' && github\.ref != 'refs\/heads\/development'\) \}\}/,
  );
});

test("CI smoke-tests each platform image natively before tagging it", async () => {
  const ci = await file(".github/workflows/ci.yml");
  const image = ci.slice(ci.indexOf("\n  publish-image:\n"), ci.indexOf("\n  publish:\n"));
  assert.match(image, /runner: ubuntu-24\.04\n/);
  assert.match(image, /runner: ubuntu-24\.04-arm\n/);
  assert.doesNotMatch(ci, /setup-qemu-action/);
  const smoke = image.indexOf("scripts/smoke-image.sh");
  assert.ok(smoke > image.indexOf("docker/build-push-action"), "smoke test after build");
  assert.ok(smoke < image.indexOf("actions/upload-artifact"), "smoke test before digest upload");
  const publish = ci.slice(ci.indexOf("\n  publish:\n"), ci.indexOf("\n  scan:\n"));
  assert.match(publish, /needs: \[gate, checks, publish-image\]/);
  assert.match(ci.slice(ci.indexOf("\n  scan:\n")), /needs: \[gate, publish\]/);
  const script = await file("scripts/smoke-image.sh");
  for (const probe of ["/internal-api/ready", "/internal-api/health", "/internal-api/version", "/internal-api/setup"]) {
    assert.ok(script.includes(probe), probe);
  }
  assert.match(script, /docker stop --time 60 "\$\{app\}"/);
  assert.match(script, /docker start "\$\{app\}"/);
  assert.ok(script.indexOf("expect_clean_stop\n") < script.indexOf('docker start "${app}"'), "the restart checks a clean stop first");
});

test("the image answers every legacy node command of existing compose files and README procedures on Bun", async () => {
  const [dockerfile, script] = await Promise.all([file("Dockerfile"), file("scripts/smoke-image.sh")]);
  const runner = dockerfile.slice(dockerfile.indexOf("AS runner"));
  assert.ok(runner.indexOf("ln -s bun /usr/local/bin/node") < runner.indexOf("USER node"));
  assert.match(runner, /^CMD \["bun", "start\.mjs"\]$/m);
  for (const command of [
    "node --liftoff-only --wasm-lazy-compilation keeper/keeper.mjs",
    'docker exec "${keeper}" node keeper/keeper.mjs --healthcheck',
    '"${image}" node updater.mjs >/dev/null',
    'docker exec "${updater}" node updater.mjs --healthcheck',
    "node redactor.mjs --healthcheck",
    '"${image}" node recover-compatibility.mjs --help',
    '--entrypoint node "${image}" ./node_modules/@prisma/prisma7/build/prisma7.js --version',
    '"${image}" migrate-deploy.mjs',
    '--user 0:0 "${image}" node -e',
    '--entrypoint node "${image}" -e',
  ])
    assert.ok(script.includes(command), command);
  assert.ok(script.includes(`"\${app}:${STARTUP_STATUS_PATH}"`), "the smoke test reads the startup status like an older updater");
  assert.match(script, /\.execPath == "\/usr\/local\/bin\/bun"/);
  assert.match(script, /^expect_no_node_binary$/m);
  assert.match(script, /--memory 256m[\s\S]*node --liftoff-only/);
  assert.doesNotMatch(script, /^\s*(?:node|npm|npx) /m);
});

test("releases emit mode=max provenance, attest SLSA and SPDX SBOM, sign with Cosign, and attach the SBOM", async () => {
  const ci = await file(".github/workflows/ci.yml");
  assert.match(ci, /provenance: mode=max/);
  assert.match(ci, /sbom: true/);
  const publish = ci.slice(ci.indexOf("\n  publish:\n"), ci.indexOf("\n  scan:\n"));
  assert.match(publish, /id-token: write/);
  assert.match(publish, /attestations: write/);
  assert.match(publish, /uses: actions\/attest-build-provenance@v4/);
  assert.match(publish, /format: spdx-json/);
  assert.match(publish, /output: sbom\.spdx\.json/);
  assert.match(publish, /uses: actions\/attest-sbom@v4/);
  assert.match(publish, /sbom-path: sbom\.spdx\.json/);
  assert.match(publish, /uses: sigstore\/cosign-installer@[0-9a-f]{40}/);
  assert.match(publish, /cosign sign --yes "\$\{IMAGE\}@\$\{DIGEST\}" "\$\{refs\[@\]\}"/);
  assert.match(publish, /gh release create "\$\{VERSION\}" \\\n\s+sbom\.spdx\.json \\/);
  assert.match(publish, /## Verification/);
  assert.match(publish, /gh attestation verify/);
  assert.match(publish, /cosign verify/);
  const order = [
    "docker buildx imagetools create",
    "actions/attest-build-provenance@v4",
    "format: spdx-json",
    "actions/attest-sbom@v4",
    "sigstore/cosign-installer@",
    "cosign sign --yes",
    "gh release create",
  ].map((marker) => publish.indexOf(marker));
  assert.ok(
    order.every((index, i) => index > 0 && (i === 0 || index > order[i - 1]!)),
    String(order),
  );
});

test("CI runs upgrades, integration tests, and database-free checks independently", async () => {
  const { integration, migrations, checks } = parse(await file(".github/workflows/ci.yml")).jobs;
  const commands = (job: { steps: { run?: string }[] }) => job.steps.map((step) => step.run).filter((run): run is string => Boolean(run));
  for (const job of [integration, migrations, checks]) {
    assert.equal(job.needs, "gate");
    assert.equal(job.if, "needs.gate.outputs.verify == 'true'");
    assert.deepEqual(job.permissions, { contents: "read" });
    assert.deepEqual(
      commands(job)
        .filter((command: string) => !command.startsWith("bun scripts/build-version"))
        .slice(0, 2),
      ["bun install --frozen-lockfile", "bun run db:generate"],
    );
  }
  for (const job of [integration, migrations]) {
    assert.equal(job.services.postgres.image, "postgres:18-alpine");
    assert.ok(job.env.DATABASE_URL);
  }
  assert.ok(commands(migrations).includes("bun run test:migrations --only-failures"));
  assert.equal(checks.services, undefined);
  assert.deepEqual(commands(checks).slice(3), [
    "bun run check",
    "bun run format:check",
    "bun scripts/audit-production.mjs",
    "bun run typecheck",
    "bun run lint",
    "bun run test --only-failures",
  ]);
  const pkg = JSON.parse(await file("package.json"));
  assert.equal(pkg.scripts.check, "bun run i18n:check && bun run styles:check && bun run heroui:check");
});

test("CI checks migration order before migrating and verifying the integration database", async () => {
  const { integration } = parse(await file(".github/workflows/ci.yml")).jobs;
  const [, , order, ...steps] = integration.steps.filter((step: { run?: string }) => step.run);
  assert.equal(order.env.BASE_REF, "${{ github.base_ref }}");
  assert.equal(order.env.BEFORE, "${{ github.event.before }}");
  assert.ok(order.run.includes('bun run migrations:check "${base}"'));
  assert.deepEqual(
    steps.map((step: { run: string }) => step.run),
    [
      "bun run db:migrate",
      "bun --bun prisma migration check",
      "bun --bun prisma db verify --strict",
      "bun run test:integration --only-failures",
    ],
  );
  const pkg = JSON.parse(await file("package.json"));
  assert.equal(pkg.scripts["migrations:check"], "bun scripts/check-migration-order.mjs");
  assert.equal(pkg.scripts["db:migrate"], "bun scripts/migrate-deploy.mjs");
});

test("CI blocks fixable high and critical image findings before anything is tagged", async () => {
  const ci = await file(".github/workflows/ci.yml");
  const image = ci.slice(ci.indexOf("\n  publish-image:\n"), ci.indexOf("\n  publish:\n"));
  const scan = image.indexOf("aquasecurity/trivy-action@");
  assert.ok(scan > image.indexOf("scripts/smoke-image.sh"), "scan after smoke test");
  assert.ok(scan < image.indexOf("actions/upload-artifact"), "scan before digest upload");
  const step = image.slice(scan, image.indexOf("\n\n", scan));
  assert.match(step, /severity: HIGH,CRITICAL/);
  assert.match(step, /ignore-unfixed: true/);
  assert.match(step, /exit-code: "1"/);
});

test("pull requests review new dependencies and every verified commit audits production dependencies", async () => {
  const ci = await file(".github/workflows/ci.yml");
  const dependencies = ci.slice(ci.indexOf("\n  dependencies:\n"), ci.indexOf("\n  checks:\n"));
  assert.match(dependencies, /if: github\.event_name == 'pull_request'\n/);
  assert.match(dependencies, /uses: actions\/dependency-review-action@v\d+(?:\.\d+){0,2}\n {8}with:\n {10}fail-on-severity: high\n/);
  const checks = ci.slice(ci.indexOf("\n  checks:\n"), ci.indexOf("\n  integration:\n"));
  assert.match(checks, /run: bun scripts\/audit-production\.mjs/);
  const exceptions = JSON.parse(await file(".github/audit-exceptions.json"));
  for (const entry of exceptions) {
    assert.match(entry.advisory, /^GHSA(?:-[0-9a-z]{4}){3}$/);
    assert.match(entry.reviewBy, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(entry.package && entry.range && entry.reason.length > 40);
  }
  assert.match(dependencies, /timeout-minutes: \d+/);
});

test("workflows pin third-party actions to a commit and reference GitHub actions by a release tag", async () => {
  const workflows = (await readdir(path.join(root, ".github/workflows"))).filter((name) => name.endsWith(".yml"));
  assert.ok(workflows.length > 0);
  for (const name of workflows) {
    const source = await file(`.github/workflows/${name}`);
    for (const [, ref] of source.matchAll(/^\s*(?:- )?uses: (.+)$/gm)) {
      if (ref.startsWith("./.github/workflows/")) continue;
      if (/^(?:actions|github)\//.test(ref)) assert.match(ref, /^[\w.-]+\/[\w./-]+@v\d+(?:\.\d+){0,2}$/, `${name}: ${ref}`);
      else assert.match(ref, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${name}: ${ref}`);
    }
  }
});

test("the image starts the supervisor with the migration and server commands and no seed", async () => {
  const dockerfile = await file("Dockerfile");
  const cmd = /^CMD \[(.*)\]$/m.exec(dockerfile)?.[1] ?? "";
  assert.equal(cmd, '"bun", "start.mjs"');
  assert.deepEqual(MIGRATE_COMMAND[1], ["migrate-deploy.mjs"]);
  assert.deepEqual(SERVER_COMMAND[1], ["server.js"]);
  assert.doesNotMatch(dockerfile, /ENTRYPOINT|seed/);
});

test("the migration wrapper uses the shipped baseline without rewriting records", async () => {
  const runner = await file("scripts/migrate-deploy.mjs");
  assert.doesNotMatch(runner, /"resolve"|"reset"|"db", "push"|"db", "update"|\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/);
  assert.match(runner, /recoverCompatibility/);
  assert.match(runner, /checkMcpAccess/);
  assert.match(await file("scripts/prisma-runner.mjs"), /APP_SECRET/);
  const baseline = /LEGACY_BASELINE = "([^"]+)"/.exec(runner)?.[1] ?? "";
  assert.ok(existsSync(path.join(root, "prisma/contract-migrations/app", baseline, "migration.json")), baseline);
  const preflight = await file("scripts/mcp-access-preflight.mjs");
  assert.match(preflight, /default_transaction_read_only = on/);
  assert.doesNotMatch(preflight, /\b(?:INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|TRUNCATE)\b|"resolve"|runPrisma/);
});

test("the image ships both migration histories, the recovery tool and all runtime entry points", async () => {
  const dockerfile = await file("Dockerfile");
  assert.match(
    dockerfile,
    /const keep = \["prisma", "@prisma\/orm-postgres", "@prisma\/orm-framework", "@prisma\/orm-family-sql", "@prisma\/orm-target-postgres", "@prisma\/orm-toolchain", "@prisma\/prisma7", "temporal-polyfill", "pg"\]/,
  );
  const runner = dockerfile.slice(dockerfile.indexOf("AS runner")).replace(/\\\n +/g, " ");
  for (const dir of ["schema", "migrations", "contract-migrations"]) {
    assert.ok(runner.includes("COPY --chown=node:node prisma/" + dir + " ./prisma/" + dir + "\n"), dir);
  }
  assert.match(runner, /COPY --from=builder --chown=node:node \/app\/src\/generated\/prisma \.\/src\/generated\/prisma\n/);
  const files = [...runner.matchAll(/^COPY --chown=node:node (.+) \.\/$/gm)].flatMap((match) => match[1].split(" "));
  for (const name of [
    "prisma.config.ts",
    "prisma7.config.ts",
    "scripts/start.mjs",
    "scripts/startup-status.mjs",
    "scripts/prisma-runner.mjs",
    "scripts/migrate-deploy.mjs",
    "scripts/recover-compatibility.mjs",
    "scripts/mcp-access-preflight.mjs",
    "scripts/updater.mjs",
    "scripts/redactor.mjs",
  ])
    assert.ok(files.includes(name), name);
});

test("image context excludes secrets and local build output", async () => {
  const ignore = (await file(".dockerignore")).split("\n");
  for (const entry of [
    "**/.env*",
    "**/.npmrc",
    ".git",
    "node_modules",
    ".next",
    "src/generated",
    "src/tests",
    "scripts/updater-test",
    "scripts/loadtest",
    "docker-compose*.yml*",
  ]) {
    assert.ok(ignore.includes(entry), entry);
  }
});

test("deploy compose pulls the published image and dev compose builds it", async () => {
  const [deploy, dev] = await Promise.all([file("docker-compose.yml"), file("docker-compose.dev.yml")]);
  assert.match(deploy, /image: ghcr\.io\/nicolaeser\/llmhub:\$\{LLMHUB_TAG:-latest\}/);
  assert.doesNotMatch(deploy + dev, /:\?/);
  assert.doesNotMatch(deploy, /build:/);
  const local = parse(dev).services;
  assert.equal(local.app.build, ".");
  assert.equal(local.app.image, "llmhub:dev");
  for (const service of Object.keys(local)) {
    assert.deepEqual(local[service].logging, { driver: "json-file", options: { "max-size": "10m", "max-file": "2" } }, service);
  }
  assert.match(deploy, /"127\.0\.0\.1:\$\{LLMHUB_PORT:-3000\}:3000"/);
  for (const source of [deploy, dev]) assert.match(source, /NODE_ENV: production/);
});

test("only dev compose publishes Postgres and Redis ports and the documented Redis URL matches", async () => {
  const [deploy, dev, readme, envExample] = await Promise.all([
    file("docker-compose.yml"),
    file("docker-compose.dev.yml"),
    file("README.md"),
    file(".env.example"),
  ]);
  const production = parse(deploy).services;
  const local = parse(dev).services;
  for (const services of [production, local]) assert.equal(services.redis.image, "redis:8-alpine");
  assert.equal(production.postgres.ports, undefined);
  assert.equal(production.redis.ports, undefined);
  assert.deepEqual(local.postgres.ports, ["127.0.0.1:5433:5432"]);
  assert.deepEqual(local.redis.ports, ["127.0.0.1:6379:6379"]);
  assert.match(readme, /REDIS_URL/);
  assert.match(envExample, /^REDIS_URL=redis:\/\/:[^@\s]+@127\.0\.0\.1:6379$/m);
});

test("compose keeps postgres and redis data in bind mounts next to the compose file", async () => {
  const [deploy, dev, gitignore, dockerignore] = await Promise.all([
    file("docker-compose.yml"),
    file("docker-compose.dev.yml"),
    file(".gitignore"),
    file(".dockerignore"),
  ]);
  for (const source of [deploy, dev]) {
    assert.match(source, /^ {6}- \.\/postgres-data:\/var\/lib\/postgresql$/m);
    assert.match(source, /^ {6}- \.\/redis-data:\/data$/m);
  }
  assert.equal(deploy.slice(deploy.search(/^volumes:/m)), "volumes:\n  login-journal:\n");
  assert.doesNotMatch(dev, /^volumes:/m);
  for (const dir of ["postgres-data", "redis-data"]) {
    assert.ok(gitignore.split("\n").includes(`/${dir}/`), dir);
    assert.ok(dockerignore.split("\n").includes(dir), dir);
  }
});

test("compose runs the optional pgvector database next to the main database without making the app wait for it", async () => {
  const [deploy, dev, envExample, gitignore, dockerignore, lint] = await Promise.all([
    file("docker-compose.yml"),
    file("docker-compose.dev.yml"),
    file(".env.example"),
    file(".gitignore"),
    file(".dockerignore"),
    file(".oxlintrc.json"),
  ]);
  for (const source of [deploy, dev]) {
    const services = composeServices(source);
    const vector = services.get("vector") ?? "";
    const app = services.get("app") ?? "";
    assert.match(vector, /^ {4}image: pgvector\/pgvector:pg18$/m);
    assert.match(vector, /^ {6}- \.\/vector-data:\/var\/lib\/postgresql$/m);
    const config = parse(source).services;
    assert.deepEqual(config.vector.environment, config.postgres.environment);
    assert.deepEqual(config.vector.healthcheck, config.postgres.healthcheck);
    assert.deepEqual(config.vector.healthcheck.test, ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB}"]);
    assert.match(vector, /"shared_buffers=\d+MB"/);
    assert.match(vector, /"maintenance_work_mem=\d+MB"/);
    assert.match(app, /^ {6}VECTOR_DATABASE_URL: postgresql:\/\/\$\{POSTGRES_USER\}:\$\{POSTGRES_PASSWORD\}@vector:5432\/\$\{POSTGRES_DB\}$/m);
    assert.doesNotMatch(app, /^ {6}vector:$/m);
  }
  const deployVector = composeServices(deploy).get("vector") ?? "";
  assert.doesNotMatch(deployVector, /ports:/);
  assert.match(deployVector, /^ {4}mem_limit: \$\{VECTOR_MEMORY_LIMIT:-(\d+)m\}$/m);
  assert.ok(Number(/VECTOR_MEMORY_LIMIT:-(\d+)m/.exec(deployVector)?.[1]) <= 512);
  assert.match(composeServices(dev).get("vector") ?? "", /^ {6}- "127\.0\.0\.1:5434:5432"$/m);
  assert.match(envExample, /^VECTOR_DATABASE_URL=postgresql:\/\/[^@\s]+@127\.0\.0\.1:5434\/\w+$/m);
  assert.ok(gitignore.split("\n").includes("/vector-data/"));
  assert.ok(dockerignore.split("\n").includes("vector-data"));
  assert.ok((JSON.parse(lint) as { ignorePatterns: string[] }).ignorePatterns.includes("vector-data/**"));
});

test("production compose drains requests on stop, rotates logs, and caps memory", async () => {
  const [deploy, au] = await Promise.all([file("docker-compose.yml"), file("docker-compose.au.yml")]);
  const durations = await Promise.all(
    (await routeFiles("src/app")).map(async (route) => Number(/export const maxDuration = (\d+);/.exec(await file(route))?.[1] ?? 0)),
  );
  const longest = Math.max(...durations);
  const logging = /^x-logging: &logging\n {2}driver: json-file\n {2}options:\n {4}max-size: "\d+m"\n {4}max-file: "\d+"\n/;
  assert.match(deploy, logging);
  const services = composeServices(deploy);
  assert.ok(services.size >= 3);
  for (const [name, block] of services) {
    assert.match(block, /^ {4}logging: \*logging$/m, name);
    assert.match(block, /^ {4}mem_limit: \S+$/m, name);
  }
  const app = services.get("app") ?? "";
  const grace = Number(/^ {4}stop_grace_period: (\d+)s$/m.exec(app)?.[1]);
  assert.ok(grace > longest, `stop_grace_period ${grace}s must exceed the longest route maxDuration ${longest}s`);
  assert.equal(stopSeconds({ Config: {} }), grace);
  assert.match(app, /^ {4}mem_limit: \$\{LLMHUB_MEMORY_LIMIT:-\d+[mg]\}$/m);
  assert.match(services.get("postgres") ?? "", /^ {4}mem_limit: \$\{POSTGRES_MEMORY_LIMIT:-\d+[mg]\}$/m);
  assert.match(services.get("redis") ?? "", /^ {4}mem_limit: \$\{REDIS_MEMORY_LIMIT:-\d+[mg]\}$/m);
  assert.match(au, logging);
  const updater = composeServices(au).get("updater") ?? "";
  assert.match(updater, /^ {4}logging: \*logging$/m);
  assert.match(updater, /^ {4}mem_limit: 256m$/m);
});

test("compose files read credentials from the generated .env", async () => {
  const [deploy, dev] = await Promise.all([file("docker-compose.yml"), file("docker-compose.dev.yml")]);
  for (const source of [deploy, dev]) {
    for (const name of ["POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB"]) {
      assert.match(source, new RegExp(`${name}: \\$\\{${name}\\}`), name);
    }
    assert.match(source, /DATABASE_URL: postgresql:\/\/\$\{POSTGRES_USER\}:\$\{POSTGRES_PASSWORD\}@postgres:5432\/\$\{POSTGRES_DB\}/);
    assert.match(source, /REDIS_URL: redis:\/\/:\$\{REDIS_PASSWORD\}@redis:6379/);
    assert.match(source, /"--requirepass", "\$\{REDIS_PASSWORD\}"/);
    assert.match(source, /REDISCLI_AUTH: \$\{REDIS_PASSWORD\}/);
    assert.doesNotMatch(source, /llmhub:\$\{POSTGRES_PASSWORD\}|-U llmhub/);
    assert.match(source, /env_file:\n {6}- \.env/);
  }
  assert.match(dev, /RUSTFS_ACCESS_KEY: \$\{S3_ACCESS_KEY_ID\}/);
  assert.match(dev, /RUSTFS_SECRET_KEY: \$\{S3_SECRET_ACCESS_KEY\}/);
});

test("generate-env.sh writes the production .env and keeps an existing one", async () => {
  const script = await file("generate-env.sh");
  assert.match(script, /^#!\/usr\/bin\/env bash$/m);
  assert.match(script, /^set_value NODE_ENV production$/m);
  assert.match(script, /--force\) FORCE=true/);
  assert.match(script, /chmod 600 "\$tmp"/);
  for (const name of [
    "LLMHUB_TAG",
    "NEXT_PUBLIC_APP_URL",
    "LLMHUB_PORT",
    "IP_MODE",
    "POSTGRES_USER",
    "POSTGRES_DB",
    "SMTP_URL",
    "SMTP_FROM",
    "OIDC_CLIENT_SECRET",
    "S3_ACCESS_KEY_ID",
    "S3_SECRET_ACCESS_KEY",
    "LLMHUB_REDACTOR_URL",
    "SENTRY_DSN",
  ]) {
    assert.match(script, new RegExp(`^\\s*ask(_secret)? ${name} `, "m"), name);
  }
  for (const name of ["POSTGRES_PASSWORD", "REDIS_PASSWORD", "APP_SECRET"]) {
    assert.match(script, new RegExp(`^generated ${name} `, "m"), name);
  }
  assert.doesNotMatch(script, /^\s*(?:set_value|ask|generated|remember) (?:DATABASE_URL|REDIS_URL) /m);
  assert.doesNotMatch(script, /127\.0\.0\.1:5433/);
  assert.doesNotMatch(script, /NODE_ENV development/);
});

const modernBash = spawnSync("bash", ["-c", "((BASH_VERSINFO[0] >= 5))"]).status === 0;

test.skipIf(!modernBash)("generate-env.sh --yes builds the production .env from the environment", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "llmhub-env-"));
  const output = path.join(dir, ".env");
  const run = (args: string[], answers: Record<string, string> = {}) =>
    spawnSync("bash", [path.join(root, "generate-env.sh"), ...args], {
      encoding: "utf8",
      input: "",
      env: {
        NODE_ENV: "production",
        PATH: process.env.PATH ?? "",
        ENV_OUTPUT: output,
        COMPOSE_SOURCE: `file://${root.replace(/\/$/, "")}`,
        ...answers,
      },
    });
  try {
    const missing = run(["--yes"]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Missing required values: NEXT_PUBLIC_APP_URL/);

    const first = run(["--yes"], {
      NEXT_PUBLIC_APP_URL: "Hub.Example.com/",
      SMTP_URL: "smtp://mailer%40example.com:p%40ss@mail.example.com:587",
    });
    assert.equal(first.status, 0, first.stderr);
    const written = await readFile(output, "utf8");
    assert.match(written, /^NODE_ENV=production$/m);
    assert.match(written, /^NEXT_PUBLIC_APP_URL=https:\/\/hub\.example\.com$/m);
    assert.match(written, /^LLMHUB_TAG=latest$/m);
    assert.match(written, /^IP_MODE=proxy$/m);
    assert.match(written, /^POSTGRES_PASSWORD=[A-Za-z0-9_-]{32}$/m);
    assert.match(written, /^APP_SECRET=[0-9a-f]{64}$/m);
    assert.match(written, /^SMTP_FROM=mailer@example\.com$/m);
    assert.match(written, /^COMPOSE_FILE=docker-compose\.yml$/m);
    assert.equal(await readFile(path.join(dir, "docker-compose.yml"), "utf8"), await file("docker-compose.yml"));
    await assert.rejects(stat(path.join(dir, "docker-compose.au.yml")));
    assert.doesNotMatch(written, /^(?:DATABASE_URL|REDIS_URL|OIDC_CLIENT_SECRET|S3_ACCESS_KEY_ID|SENTRY_DSN)=/m);

    const invalidMode = run(["--yes", "--force"], { IP_MODE: "x-forwarded-for" });
    assert.equal(invalidMode.status, 1);
    assert.match(invalidMode.stderr, /IP_MODE/);
    assert.equal(await readFile(output, "utf8"), written);

    const invalidDsn = run(["--yes", "--force"], { SENTRY_DSN: "key@sentry.example/1" });
    assert.equal(invalidDsn.status, 1);
    assert.match(invalidDsn.stderr, /SENTRY_DSN/);
    assert.equal(await readFile(output, "utf8"), written);

    const refused = run(["--yes"], { NEXT_PUBLIC_APP_URL: "https://other.example.com" });
    assert.equal(refused.status, 1);
    assert.equal(await readFile(output, "utf8"), written);

    await appendFile(output, "EXTRA_SETTING=kept\n");
    const updated = run(["--yes", "--force"], {
      OIDC_CLIENT_SECRET: "sso-secret",
      IP_MODE: "cloudflare",
      AUTO_UPDATE: "yes",
      SENTRY_DSN: "https://key@o1.ingest.sentry.example/2",
    });
    assert.equal(updated.status, 0, updated.stderr);
    const next = await readFile(output, "utf8");
    for (const name of ["APP_SECRET", "POSTGRES_PASSWORD", "REDIS_PASSWORD", "SMTP_URL", "NEXT_PUBLIC_APP_URL"]) {
      const line = new RegExp(`^${name}=.*$`, "m");
      assert.equal(line.exec(next)?.[0], line.exec(written)?.[0], name);
    }
    assert.match(next, /^OIDC_CLIENT_SECRET=sso-secret$/m);
    assert.match(next, /^IP_MODE=cloudflare$/m);
    assert.match(next, /^SENTRY_DSN=https:\/\/key@o1\.ingest\.sentry\.example\/2$/m);
    assert.match(next, /^EXTRA_SETTING=kept$/m);
    assert.match(next, /^COMPOSE_FILE=docker-compose\.yml:docker-compose\.au\.yml$/m);
    assert.equal(await readFile(path.join(dir, "docker-compose.au.yml"), "utf8"), await file("docker-compose.au.yml"));
    assert.equal(await readFile(`${output}.bak`, "utf8"), `${written}EXTRA_SETTING=kept\n`);

    await writeFile(output, next.replace(/^COMPOSE_FILE=.*$/m, "COMPOSE_FILE=docker-compose.au.yml:docker-compose.rm.yml"));
    const legacy = run(["--yes", "--force"]);
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.match(await readFile(output, "utf8"), /^COMPOSE_FILE=docker-compose\.yml:docker-compose\.au\.yml:docker-compose\.rm\.yml$/m);
    assert.equal(await readFile(path.join(dir, "docker-compose.rm.yml"), "utf8"), await file("docker-compose.rm.yml"));

    const off = run(["--yes", "--force"], { AUTO_UPDATE: "no" });
    assert.equal(off.status, 0, off.stderr);
    assert.match(await readFile(output, "utf8"), /^COMPOSE_FILE=docker-compose\.yml:docker-compose\.rm\.yml$/m);

    const invalidUpdate = run(["--yes", "--force"], { AUTO_UPDATE: "sometimes" });
    assert.equal(invalidUpdate.status, 1);
    assert.match(invalidUpdate.stderr, /AUTO_UPDATE/);
    assert.equal((await stat(output)).mode & 0o777, 0o600);

    const digest = `sha256:${"a".repeat(64)}`;
    for (const tag of [`latest@${digest}`, `dev@${digest}`, "v2026.10.12.abc1234"]) {
      const pinned = run(["--yes", "--force"], { LLMHUB_TAG: tag });
      assert.equal(pinned.status, 0, pinned.stderr);
      assert.equal((await readFile(output, "utf8")).split("\n").includes(`LLMHUB_TAG=${tag}`), true);
    }
    const invalidPin = run(["--yes", "--force"], { LLMHUB_TAG: "latest@sha256:abc1234" });
    assert.equal(invalidPin.status, 1);
    assert.match(invalidPin.stderr, /LLMHUB_TAG/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the runner carries the updater next to the migration script", async () => {
  const dockerfile = await file("Dockerfile");
  const runner = dockerfile.slice(dockerfile.indexOf("AS runner"));
  assert.match(runner, /COPY --chown=node:node scripts\/updater \.\/updater\n/);
  assert.match(runner, /COPY --chown=node:node scripts\/redactor \.\/redactor\n/);
  assert.match(runner, /install -d -o node -g node -m 0755 \/models\b/);
  assert.ok(runner.indexOf("/models") < runner.indexOf("USER node"));
  assert.match(runner, /COPY --from=builder --chown=node:node \/app\/\.next\/keeper \.\/keeper\n/);
  assert.match(runner, /install -d -o node -g node -m 0700 \/login-journal\b/);
  assert.ok(runner.indexOf("/login-journal") < runner.indexOf("USER node"));
  assert.match(runner, /install -d -o root -g root -m 0700 \/root\/\.llmhub-updater\b/);
  assert.match(runner, /VOLUME \["\/login-journal", "\/root\/\.llmhub-updater"\]/);
  const entry = await file("scripts/updater.mjs");
  assert.match(entry, /from "\.\/updater\/agent\.mjs"/);
  assert.match(entry, /--healthcheck/);
});

test("the keeper refreshes sign-ins from the image without the app, Redis, or migrations", async () => {
  const [deploy, dockerfile, pkg, build, smoke] = await Promise.all([
    file("docker-compose.yml"),
    file("Dockerfile"),
    file("package.json"),
    file("scripts/build-keeper.mjs"),
    file("scripts/smoke-image.sh"),
  ]);
  const services = composeServices(deploy);
  const keeper = services.get("keeper") ?? "";
  const command = /^ {4}command: \[(.*)\]$/m.exec(keeper)?.[1] ?? "";
  assert.equal(command, '"node", "--liftoff-only", "--wasm-lazy-compilation", "keeper/keeper.mjs"');
  const [runtime, ...keeperArgs] = command.replaceAll('"', "").split(", ");
  assert.ok(smoke.includes(`${runtime} ${keeperArgs.join(" ")}`), "the smoke test starts the keeper like compose");
  assert.match(keeper, /image: ghcr\.io\/nicolaeser\/llmhub:\$\{LLMHUB_TAG:-latest\}/);
  assert.match(keeper, /^ {4}restart: unless-stopped$/m);
  assert.match(keeper, /depends_on:\n {6}- postgres\n/);
  assert.match(keeper, /env_file:\n {6}- \.env\n/);
  assert.match(keeper, /DATABASE_URL: postgresql:\/\/\$\{POSTGRES_USER\}:\$\{POSTGRES_PASSWORD\}@postgres:5432\/\$\{POSTGRES_DB\}/);
  assert.match(keeper, /^ {6}- login-journal:\/login-journal$/m);
  assert.match(keeper, /test: \["CMD", "node", "keeper\/keeper\.mjs", "--healthcheck"\]/);
  assert.match(keeper, /^ {4}mem_limit: 256m$/m);
  assert.doesNotMatch(keeper, /REDIS_URL|ports:|docker\.sock|user:|service_healthy/);
  assert.match(services.get("app") ?? "", /^ {6}- login-journal:\/login-journal$/m);
  assert.match(services.get("app") ?? "", new RegExp(`^ {6}${KEEPER_MODE_ENV}: ${SEPARATE_KEEPER}$`, "m"));
  assert.equal((KEEPER_COMMAND[1] as string[]).join(" "), keeperArgs.join(" "), "the embedded keeper starts like the keeper service");
  assert.equal(JSON.parse(pkg).scripts["keeper:build"], "bun scripts/build-keeper.mjs");
  assert.match(build, /^import \{ build \} from "bun";$/m);
  assert.match(build, /await build\(\{/);
  assert.match(build, /entrypoints: \[`\$\{root\}src\/\$\{name\}\/main\.ts`\]/);
  assert.match(build, /outdir: `\$\{root\}\$\{outDir\}`/);
  assert.match(build, /await bundle\("keeper", KEEPER_OUT_DIR\);/);
  assert.match(build, /KEEPER_OUT_DIR = "\.next\/keeper"/);
  assert.match(build, /naming: \{ entry: `\$\{name\}\.mjs`/);
  assert.match(build, /splitting: true/);
  assert.match(build, /external: \["pg-native"\]/);
  assert.match(dockerfile, /bun run build && bun run keeper:build/);
});

test("the image carries the backup tool and the PostgreSQL client of the bundled server", async () => {
  const [deploy, dockerfile, build] = await Promise.all([file("docker-compose.yml"), file("Dockerfile"), file("scripts/build-keeper.mjs")]);
  const major = /image: postgres:(\d+)-alpine/.exec(deploy)?.[1];
  assert.match(dockerfile, new RegExp(`apk add --no-cache postgresql${major}-client`));
  assert.match(dockerfile, /\/app\/\.next\/backup \.\/backup/);
  assert.match(build, /await bundle\("backup", BACKUP_OUT_DIR\);/);
});

test.skipIf(!modernBash)("generate-env.sh --rotate-app-secret keeps the old secret and every other line", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "llmhub-rotate-"));
  const output = path.join(dir, ".env");
  const old = "o".repeat(40);
  const run = () =>
    spawnSync("bash", [path.join(root, "generate-env.sh"), "--rotate-app-secret"], {
      encoding: "utf8",
      input: "",
      env: { NODE_ENV: "production", PATH: process.env.PATH ?? "", ENV_OUTPUT: output },
    });
  try {
    assert.equal(run().status, 1);
    await writeFile(output, `# kept\nNODE_ENV=production\nAPP_SECRET=${old}\nEXTRA='a b'\n`);
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    const once = await readFile(output, "utf8");
    const secret = /^APP_SECRET=([0-9a-f]{64})$/m.exec(once)?.[1];
    assert.ok(secret);
    assert.ok(!first.stderr.includes(secret) && !first.stderr.includes(old));
    assert.equal(once, `# kept\nNODE_ENV=production\nAPP_SECRET=${secret}\nAPP_SECRET_PREVIOUS=${old}\nEXTRA='a b'\n`);
    assert.equal(run().status, 0);
    const twice = await readFile(output, "utf8");
    assert.match(twice, new RegExp(`^APP_SECRET_PREVIOUS=${secret},${old}$`, "m"));
    assert.equal(twice.match(/^APP_SECRET/gm)?.length, 2);
    assert.equal((await stat(output)).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Redis snapshots atomically and keeps accepting writes when a snapshot fails", async () => {
  const redis = composeServices(await file("docker-compose.yml")).get("redis") ?? "";
  assert.match(
    redis,
    /command: \["redis-server", "--appendonly", "no", "--save", "60 1", "--stop-writes-on-bgsave-error", "no", "--requirepass", "\$\{REDIS_PASSWORD\}"\]/,
  );
});

test("the auto-update overlay labels the app and keeper and adds the updater", async () => {
  const [deploy, dev, au] = await Promise.all([file("docker-compose.yml"), file("docker-compose.dev.yml"), file("docker-compose.au.yml")]);
  assert.doesNotMatch(deploy + dev, /docker\.sock|updater/);
  const target = '    labels:\n      llmhub.updater.target: "true"\n\n';
  const services = composeServices(au);
  assert.deepEqual([...services.keys()], ["app", "keeper", "updater"]);
  assert.equal(services.get("app"), target);
  assert.equal(services.get("keeper"), target);
  assert.ok(composeServices(deploy).has("app") && composeServices(deploy).has("keeper"));
  assert.doesNotMatch(au, /^volumes:|^networks:/m);
  const updater = services.get("updater") ?? "";
  assert.match(updater, /image: ghcr\.io\/nicolaeser\/llmhub:\$\{LLMHUB_TAG:-latest\}/);
  assert.match(updater, /pull_policy: always/);
  assert.match(updater, /restart: unless-stopped/);
  assert.match(updater, /user: "0:0"/);
  assert.match(updater, /command: \["node", "updater\.mjs"\]/);
  assert.match(updater, /environment:\n {6}APP_SECRET: \$\{APP_SECRET\}\n {4}volumes:/);
  assert.match(updater, /^ {6}- \/var\/run\/docker\.sock:\/var\/run\/docker\.sock$/m);
  assert.match(updater, /test: \["CMD", "node", "updater\.mjs", "--healthcheck"\]/);
  assert.doesNotMatch(updater, /env_file|ports:|privileged|cap_add|build:/);
  assert.equal(au.split("\n").filter((line) => line.includes("docker.sock")).length, 1);
});

test("the redaction model overlay runs PII-Tracer on an internal network next to the app", async () => {
  const [deploy, au, rm] = await Promise.all([file("docker-compose.yml"), file("docker-compose.au.yml"), file("docker-compose.rm.yml")]);
  assert.doesNotMatch(deploy + au, /redactor/);
  assert.match(rm, /^x-logging: &logging\n {2}driver: json-file\n {2}options:\n {4}max-size: "\d+m"\n {4}max-file: "\d+"\n/);
  assert.doesNotMatch(rm, /ports:|docker\.sock|privileged|cap_add|build:|:latest|user: "0:0"/);
  const services = composeServices(rm);
  assert.deepEqual([...services.keys()], ["app", "redactor-fetch", "redactor-model", "redactor"]);

  const app = services.get("app") ?? "";
  assert.equal(app, "    environment:\n      LLMHUB_REDACTOR_URL: http://redactor:8080\n    networks:\n      - default\n      - redactor\n\n");

  for (const name of ["redactor-fetch", "redactor-model", "redactor"]) {
    const block = services.get(name) ?? "";
    assert.match(block, /^ {4}logging: \*logging$/m, name);
    assert.match(block, /^ {4}mem_limit: \S+$/m, name);
    assert.match(block, /^ {4}restart: \S+$/m, name);
  }
  for (const name of ["redactor-model", "redactor"]) {
    const block = services.get(name) ?? "";
    assert.match(block, /^ {4}networks:\n {6}- redactor\n {4}\w/m, name);
    assert.match(block, /^ {4}healthcheck:\n {6}test: \[/m, name);
    assert.match(block, /^ {4}cpus: \S+$/m, name);
    assert.match(block, /^ {6}- redactor-models:\/models:ro$/m, name);
  }

  for (const name of ["redactor-fetch", "redactor"]) {
    assert.match(services.get(name) ?? "", /^ {4}labels:\n {6}llmhub\.updater\.target: "true"\n/m, name);
  }
  assert.doesNotMatch(services.get("redactor-model") ?? "", /llmhub\.updater\.target/);

  const fetcher = services.get("redactor-fetch") ?? "";
  assert.match(fetcher, /image: ghcr\.io\/nicolaeser\/llmhub:\$\{LLMHUB_TAG:-latest\}/);
  assert.match(fetcher, /command: \["node", "redactor\.mjs", "fetch"\]/);
  assert.match(fetcher, new RegExp(`LLMHUB_REDACTOR_REVISION: \\$\\{LLMHUB_REDACTOR_REVISION:-${DEFAULT_REVISION}\\}`));
  assert.match(DEFAULT_REVISION, /^[0-9a-f]{40}$/);
  assert.match(fetcher, /^ {6}- redactor-models:\/models$/m);
  assert.doesNotMatch(fetcher, /networks:/);

  const model = services.get("redactor-model") ?? "";
  assert.match(model, /image: ghcr\.io\/ggml-org\/llama\.cpp:server-b\d+\n/);
  assert.match(model, /user: "65534:65534"/);
  assert.match(model, /redactor-fetch:\n {8}condition: service_completed_successfully/);
  assert.ok(model.includes(`/models/current/${BACKBONE_FILE}`));
  for (const flag of ["--embeddings", "--pooling", "--ctx-size", "--batch-size", "--ubatch-size", "--parallel"]) {
    assert.ok(model.includes(`"${flag}"`), flag);
  }
  assert.equal(model.match(/\$\{LLMHUB_REDACTOR_WINDOW:-2048\}/g)?.length, 3);
  assert.match(model, /mem_limit: \$\{REDACTOR_MEMORY_LIMIT:-\d+[mg]\}/);

  const adapter = services.get("redactor") ?? "";
  assert.match(adapter, /image: ghcr\.io\/nicolaeser\/llmhub:\$\{LLMHUB_TAG:-latest\}/);
  assert.match(adapter, /command: \["node", "redactor\.mjs"\]/);
  assert.match(adapter, /redactor-model:\n {8}condition: service_healthy/);
  assert.match(adapter, /test: \["CMD", "node", "redactor\.mjs", "--healthcheck"\]/);
  assert.doesNotMatch(adapter, /^ {4}user:/m);

  assert.match(rm, /\nnetworks:\n {2}redactor:\n {4}internal: true\n/);
  assert.match(rm, /\nvolumes:\n {2}redactor-models:\n?$/);
  const entry = await file("scripts/redactor.mjs");
  assert.doesNotMatch(adapter, /LLMHUB_REDACTOR_MODEL_URL/);
  assert.match(entry, /DEFAULT_MODEL_URL = "http:\/\/redactor-model:8080"/);
  assert.match(entry, /--healthcheck/);
  assert.match(entry, /"fetch"/);
});
