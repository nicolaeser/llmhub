import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, onTestFinished } from "bun:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { buildVersion } from "../../scripts/build-version.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const sha = "a1b2c3d" + "0".repeat(33);
const workflow = (name: string) => parse(readFileSync(path.join(root, `.github/workflows/${name}.yml`), "utf8"));

test("each channel has a commit-based release version and a single rolling image tag", () => {
  assert.deepEqual(buildVersion("main", sha, "2026-11-15"), {
    version: "v2026.11.15.a1b2c3d",
    prerelease: false,
    imageTag: "latest",
  });
  assert.deepEqual(buildVersion("development", sha, "2026-11-15"), {
    version: "vdev2026.11.15.a1b2c3d",
    prerelease: true,
    imageTag: "dev",
  });
});

test("feature branches and malformed commit metadata cannot publish a release", () => {
  for (const channel of ["dev/context", "", "latest"]) assert.throws(() => buildVersion(channel, sha, "2026-11-15"));
  for (const commit of ["a1b2c3d", "HEAD", "--all", "A".repeat(40)]) {
    assert.throws(() => buildVersion("main", commit, "2026-11-15"));
  }
  for (const date of ["2026-02-30", "2026-13-01", "2026.11.15", "2026-11-15\nimage_tag=latest"]) {
    assert.throws(() => buildVersion("main", sha, date));
  }
});

test("the version command uses the built commit date even when HEAD and wall time differ", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "llmhub-version-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_COMMITTER_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  git("init", "--quiet");
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "first"], {
    cwd,
    env: { ...env, GIT_AUTHOR_DATE: "2020-01-01T10:00:00Z", GIT_COMMITTER_DATE: "2024-02-29T23:00:00-04:00" },
  });
  const built = git("rev-parse", "HEAD");
  git("-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "second");
  const output = path.join(cwd, "output");
  execFileSync(process.execPath, [path.join(root, "scripts/build-version.mjs")], {
    cwd,
    env: { ...env, CHANNEL: "development", GITHUB_SHA: built, GITHUB_OUTPUT: output },
  });
  const fields = Object.fromEntries(
    readFileSync(output, "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );
  assert.deepEqual(fields, { version: `vdev2024.02.29.${built.slice(0, 7)}`, prerelease: "true", image_tag: "dev" });
});

test("only release pushes compute the version, and it reaches the image and the release", () => {
  const { checks, "publish-image": image, publish } = workflow("ci").jobs;
  const command = checks.steps.find((step: { id?: string }) => step.id === "version");
  assert.equal(command.run, "bun scripts/build-version.mjs");
  assert.equal(command.env.CHANNEL, "${{ github.ref_name }}");
  assert.match(command.if, /^needs\.gate\.outputs\.publish == 'true' && /);
  assert.equal(checks.steps[0].uses, "actions/checkout@v7");
  for (const field of ["version", "prerelease", "image_tag"]) {
    assert.equal(checks.outputs[field], `\${{ steps.version.outputs.${field} }}`);
  }
  assert.equal(image.env.BUILD_ID, "${{ needs.checks.outputs.version }}");
  assert.equal(publish.env.VERSION, "${{ needs.checks.outputs.version }}");
  assert.equal(publish.env.IMAGE_TAG, "${{ needs.checks.outputs.image_tag }}");
  const build = image.steps.find((step: { id?: string }) => step.id === "build").with;
  assert.match(build.labels, /^org\.opencontainers\.image\.version=\$\{\{ env\.BUILD_ID \}\}$/m);
  assert.equal(build["build-args"].trim(), "BUILD_ID=${{ env.BUILD_ID }}");
});

test("only the combined manifest publishes an image tag and subsequent checks use its digest", () => {
  const { "publish-image": image, publish, scan } = workflow("ci").jobs;
  const build = image.steps.find((step: { id?: string }) => step.id === "build").with;
  assert.equal(build.tags, undefined);
  assert.equal(build.push, undefined);
  const platform = "${{ env.IMAGE }}@${{ steps.build.outputs.digest }}";
  assert.equal(image.steps.find((step: { name?: string }) => step.name === "Smoke test").env.IMAGE_REF, platform);
  assert.equal(image.steps.find((step: { name?: string }) => step.name === "Scan image").with["image-ref"], platform);

  const commands = publish.steps.map((step: { run?: string }) => step.run).join("\n");
  assert.deepEqual(commands.match(/docker buildx imagetools create|docker push/g), ["docker buildx imagetools create"]);
  assert.deepEqual(commands.match(/(?:--tag|-t)[= ]\S+/g), ['--tag "${IMAGE}:${IMAGE_TAG}"']);
  assert.doesNotMatch(commands, /\$\{IMAGE\}:\$\{VERSION\}/);
  assert.equal(publish.outputs.digest, "${{ steps.manifest.outputs.digest }}");
  const scanImage = scan.steps.find((step: { uses?: string }) => step.uses?.startsWith("aquasecurity/trivy-action@"));
  assert.equal(scanImage.with["image-ref"], "${{ env.IMAGE }}@${{ needs.publish.outputs.digest }}");
});

test.skipIf(spawnSync("bash", ["--version"]).status !== 0)("GitHub release notes pin each channel to the published digest", () => {
  const { steps } = workflow("ci").jobs.publish;
  const release = steps.find((step: { name?: string }) => step.name === "Publish GitHub release");
  const image = "ghcr.io/example/llmhub";
  const digest = `sha256:${"f".repeat(64)}`;
  const stub = 'PATH=\ngh() { [[ "$2" != view ]] || return 1; printf "%s\\n" "$@"; }';
  for (const channel of ["main", "development"]) {
    const { version, prerelease, imageTag } = buildVersion(channel, sha, "2026-11-15");
    const lines = execFileSync("bash", ["-ec", `${stub}\n${release.run}`], {
      encoding: "utf8",
      env: {
        NODE_ENV: process.env.NODE_ENV,
        PATH: process.env.PATH,
        GITHUB_SHA: sha,
        GITHUB_REF_NAME: channel,
        GITHUB_REPOSITORY: "example/llmhub",
        GITHUB_REPOSITORY_OWNER: "example",
        VERSION: version,
        PRERELEASE: String(prerelease),
        IMAGE: image,
        IMAGE_TAG: imageTag,
        DIGEST: digest,
      },
    }).split("\n");
    assert.deepEqual(lines.slice(0, 3), ["release", "create", version]);
    assert.equal(lines.includes("--prerelease"), prerelease);
    assert.deepEqual(
      lines.filter((line) => line.startsWith(image)),
      [`${image}:${imageTag}`, `${image}@${digest}`],
    );
    assert.ok(lines.some((line) => line.includes(`LLMHUB_TAG=${imageTag}@${digest}`)));
  }
});
