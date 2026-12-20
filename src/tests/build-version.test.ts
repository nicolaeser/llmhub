import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { buildVersion } from "../../scripts/build-version.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const sha = "a1b2c3d" + "0".repeat(33);
const workflow = (name: string) => parse(readFileSync(path.join(root, `.github/workflows/${name}.yml`), "utf8"));

test("each channel has a commit-based release version and a single rolling image tag", () => {
  assert.deepEqual(buildVersion("main", sha, "2026-11-15"), {
    version: "v2026.11.15.a1b2c3d", prerelease: false,
    imageTag: "latest",
  });
  assert.deepEqual(buildVersion("development", sha, "2026-11-15"), {
    version: "vdev2026.11.15.a1b2c3d", prerelease: true,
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

test("the version command uses the built commit date even when HEAD and wall time differ", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "llmhub-version-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_EMAIL: "test@example.invalid" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  git("init", "--quiet");
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "first"], {
    cwd, env: { ...env, GIT_AUTHOR_DATE: "2020-01-01T10:00:00Z", GIT_COMMITTER_DATE: "2024-02-29T23:00:00-04:00" },
  });
  const built = git("rev-parse", "HEAD");
  git("-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "second");
  const output = path.join(cwd, "output");
  execFileSync(process.execPath, [path.join(root, "scripts/build-version.mjs")], {
    cwd, env: { ...env, CHANNEL: "development", GITHUB_SHA: built, GITHUB_OUTPUT: output },
  });
  const fields = Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map((line) => {
    const index = line.indexOf("=");
    return [line.slice(0, index), line.slice(index + 1)];
  }));
  assert.deepEqual(fields, { version: `vdev2024.02.29.${built.slice(0, 7)}`, prerelease: "true", image_tag: "dev" });
});

test("feature pushes run quality checks while only release branches build and publish images", () => {
  const verify = workflow("verify");
  const release = workflow("release");
  const pipeline = workflow("pipeline");
  assert.deepEqual(verify.on.push.branches, ["dev/**"]);
  assert.deepEqual(verify.on.pull_request.branches, ["main", "development"]);
  assert.deepEqual(release.on.push.branches, ["main", "development"]);
  assert.equal(verify.jobs.verify.with?.publish, undefined);
  assert.equal(pipeline.on.workflow_call.inputs.publish.default, false);
  assert.equal(release.jobs.build.with.publish, true);
  assert.equal(pipeline.jobs.version.if, "inputs.publish");
  const command = pipeline.jobs.version.steps.find((step: { id?: string }) => step.id === "version");
  assert.equal(command.env.CHANNEL, "${{ github.ref_name }}");
  assert.equal(pipeline.jobs.image.if, "inputs.publish");
  assert.deepEqual(pipeline.jobs.image.needs, ["version", "quality"]);
  assert.equal(pipeline.jobs.quality.if, "always()");
  assert.deepEqual(pipeline.jobs.quality.needs, ["integration", "migrations", "checks"]);
  const gate = pipeline.jobs.quality.steps[0];
  assert.equal(gate.env.RESULTS, "${{ toJSON(needs) }}");
  assert.match(gate.run, /jq -e 'all\(\.\[\]; \.result == "success"\)' <<< "\$RESULTS"/);
  assert.equal(verify.jobs.dependencies.if, "github.event_name == 'pull_request'");
  assert.equal(pipeline.jobs.version.steps[0].uses, "actions/checkout@v7");
});

test("only the combined manifest publishes an image tag and subsequent checks use its digest", () => {
  const pipeline = workflow("pipeline");
  const { version, image } = pipeline.jobs;
  const { publish, scan } = workflow("release").jobs;
  const meta = version.steps.find((step: { id?: string }) => step.id === "meta").with;
  assert.equal(meta.flavor, "latest=false");
  assert.equal(meta.tags, "type=raw,value=${{ steps.version.outputs.image_tag }}");
  assert.equal(meta.labels, "org.opencontainers.image.version=${{ steps.version.outputs.version }}");
  assert.equal(version.outputs.image_tag, "${{ steps.version.outputs.image_tag }}");
  assert.equal(pipeline.on.workflow_call.outputs.image_tag.value, "${{ jobs.version.outputs.image_tag }}");
  assert.equal(publish.env.IMAGE_TAG, "${{ needs.build.outputs.image_tag }}");

  const build = image.steps.find((step: { id?: string }) => step.id === "build").with;
  assert.equal(build.tags, undefined);
  assert.equal(build.push, undefined);
  const platform = "${{ env.REGISTRY }}/${{ env.IMAGE_NAME }}@${{ steps.build.outputs.digest }}";
  assert.equal(image.steps.find((step: { name?: string }) => step.name === "Smoke test").env.IMAGE_REF, platform);
  assert.equal(image.steps.find((step: { name?: string }) => step.name === "Scan image").with["image-ref"], platform);

  const commands = publish.steps.map((step: { run?: string }) => step.run).join("\n");
  assert.deepEqual(commands.match(/docker buildx imagetools create|docker push/g), ["docker buildx imagetools create"]);
  assert.deepEqual(commands.match(/(?:--tag|-t)[= ]\S+/g), ['--tag "${IMAGE}:${IMAGE_TAG}"']);
  assert.doesNotMatch(commands, /\$\{IMAGE\}:\$\{VERSION\}/);
  assert.equal(publish.outputs.digest, "${{ steps.manifest.outputs.digest }}");
  const scanImage = scan.steps.find((step: { uses: string }) => step.uses.startsWith("aquasecurity/trivy-action@"));
  assert.equal(scanImage.with["image-ref"], "${{ env.IMAGE }}@${{ needs.publish.outputs.digest }}");
});

test("GitHub release notes pin each channel to the published digest", {
  skip: spawnSync("bash", ["--version"]).status !== 0,
}, () => {
  const { steps } = workflow("release").jobs.publish;
  const release = steps.find((step: { name?: string }) => step.name === "Publish GitHub release");
  const image = "ghcr.io/example/llmhub";
  const digest = `sha256:${"f".repeat(64)}`;
  const stub = 'PATH=\ngh() { [[ "$2" != view ]] || return 1; printf "%s\\n" "$@"; }';
  for (const channel of ["main", "development"]) {
    const { version, prerelease, imageTag } = buildVersion(channel, sha, "2026-11-15");
    const lines = execFileSync("bash", ["-ec", `${stub}\n${release.run}`], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH, GITHUB_SHA: sha, GITHUB_REF_NAME: channel, GITHUB_REPOSITORY: "example/llmhub",
        GITHUB_REPOSITORY_OWNER: "example", VERSION: version, PRERELEASE: String(prerelease),
        IMAGE: image, IMAGE_TAG: imageTag, DIGEST: digest,
      },
    }).split("\n");
    assert.deepEqual(lines.slice(0, 3), ["release", "create", version]);
    assert.equal(lines.includes("--prerelease"), prerelease);
    assert.deepEqual(lines.filter((line) => line.startsWith(image)), [`${image}:${imageTag}`, `${image}@${digest}`]);
    assert.ok(lines.some((line) => line.includes(`LLMHUB_TAG=${imageTag}@${digest}`)));
  }
});
