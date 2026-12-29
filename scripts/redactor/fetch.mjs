import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, readlink, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { HttpError, open, requestJson } from "./http.mjs";
import { errorCode, log } from "./log.mjs";
import {
  checkedFacts,
  CURRENT_LINK,
  DEFAULT_REVISION,
  fileFacts,
  HEAD_CONFIG_FILE,
  HEADS_FILE,
  MODEL_FILES,
  MODEL_REPO,
  PINNED_FILES,
  REVISION,
} from "./model-files.mjs";

const DOWNLOAD_TIMEOUT_MS = 60_000;
const VERIFIED_SUFFIX = ".verified";

async function alreadyVerified(file, facts) {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size !== facts.size) return false;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest("hex") === facts.sha256;
  } catch {
    return false;
  }
}

async function markVerified(file, facts) {
  await writeFile(`${file}${VERIFIED_SUFFIX}`, `sha256:${facts.sha256}\n`, { mode: 0o644 });
}

function progress(name, total) {
  let seen = 0;
  let reported = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      seen += chunk.length;
      const percent = total ? Math.floor((seen / total) * 10) * 10 : 0;
      if (percent > reported) {
        reported = percent;
        log("info", "redactor.fetch_progress", { file: name, percent });
      }
      done(null, chunk);
    },
  });
}

function digestMismatch(name) {
  return Object.assign(new Error(`${name} does not match the pinned revision`), { code: "MODEL_DIGEST_MISMATCH" });
}

export async function downloadFile({ url, file, facts, name }) {
  const part = `${file}.part`;
  checkedFacts(name, facts.size, facts.sha256);
  const hash = createHash("sha256");
  const res = await open(url, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
  const status = res.statusCode ?? 0;
  if (status !== 200) {
    res.resume();
    throw new HttpError(status, `download of ${name} answered ${status}`);
  }
  let size = 0;
  const hashing = new Transform({
    transform(chunk, _encoding, done) {
      size += chunk.length;
      if (size > facts.size) return done(digestMismatch(name));
      hash.update(chunk);
      done(null, chunk);
    },
  });
  try {
    await pipeline(res, hashing, progress(name, facts.size), createWriteStream(part, { mode: 0o644 }));
    if (size !== facts.size || hash.digest("hex") !== facts.sha256) throw digestMismatch(name);
    await rename(part, file);
  } finally {
    await rm(part, { force: true });
  }
  await markVerified(file, facts);
}

async function pointCurrent(dir, revision) {
  const link = path.join(dir, CURRENT_LINK);
  const staged = `${link}.tmp`;
  await unlink(staged).catch(() => undefined);
  await symlink(revision, staged);
  await rename(staged, link);
}

async function pruneOtherRevisions(dir, revision) {
  for (const entry of await readdir(dir)) {
    if (REVISION.test(entry) && entry !== revision) await rm(path.join(dir, entry), { recursive: true, force: true });
  }
}

function configDigest(revision, configSha256) {
  if (!REVISION.test(revision)) {
    throw Object.assign(new Error("LLMHUB_REDACTOR_REVISION must be a 40-character commit hash"), { code: "INVALID_REVISION" });
  }
  const pinned = PINNED_FILES[revision]?.[HEAD_CONFIG_FILE].sha256;
  if (pinned && configSha256 !== undefined && configSha256 !== pinned) throw digestMismatch(HEAD_CONFIG_FILE);
  return configSha256 ?? pinned ?? PINNED_FILES[DEFAULT_REVISION][HEAD_CONFIG_FILE].sha256;
}

export async function revisionFacts(endpoint, revision, configSha256) {
  const digest = configDigest(revision, configSha256);
  if (PINNED_FILES[revision]) return PINNED_FILES[revision];
  const tree = await requestJson(`${endpoint}/api/models/${MODEL_REPO}/tree/${revision}`, {
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
    requireHttps: true,
  });
  return fileFacts(tree, digest);
}

export async function readModelHeads({ dir, revision, configSha256 }) {
  const digest = configDigest(revision, configSha256);
  if ((await readlink(path.join(dir, CURRENT_LINK))) !== revision) throw digestMismatch(CURRENT_LINK);
  const target = path.join(dir, revision);
  const heads = path.join(target, HEADS_FILE);
  const headsDigest =
    PINNED_FILES[revision]?.[HEADS_FILE].sha256 ??
    /^sha256:([a-f0-9]{64})$/.exec((await readFile(`${heads}${VERIFIED_SUFFIX}`, "utf8")).trim())?.[1];
  async function checkedBytes(name, expected) {
    const bytes = await readFile(path.join(target, name));
    if (createHash("sha256").update(bytes).digest("hex") !== expected) throw digestMismatch(name);
    return bytes;
  }
  return Promise.all([checkedBytes(HEADS_FILE, headsDigest), checkedBytes(HEAD_CONFIG_FILE, digest)]);
}

export async function fetchModel({ dir, revision, endpoint, configSha256 }) {
  const facts = await revisionFacts(endpoint, revision, configSha256);
  const target = path.join(dir, revision);
  await mkdir(target, { recursive: true });
  for (const name of MODEL_FILES) {
    const file = path.join(target, name);
    if (await alreadyVerified(file, facts[name])) {
      await markVerified(file, facts[name]);
      continue;
    }
    log("info", "redactor.fetch_start", { file: name, bytes: facts[name].size, revision });
    try {
      await downloadFile({ url: `${endpoint}/${MODEL_REPO}/resolve/${revision}/${name}`, file, facts: facts[name], name });
    } catch (err) {
      log("error", "redactor.fetch_failed", { file: name, code: errorCode(err) });
      throw err;
    }
    log("info", "redactor.fetch_done", { file: name });
  }
  await pointCurrent(dir, revision);
  await pruneOtherRevisions(dir, revision);
  log("info", "redactor.model_ready", { revision });
}
