import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const IMAGE = "postgres:18-alpine";
const CONNECTION = ["PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE", "PGAPPNAME", "PGCONNECT_TIMEOUT"];

function works(command: string, args: string[]): string {
  const result = spawnSync(command, args, { encoding: "utf8" });
  return result.status === 0 ? result.stdout : "";
}

function wrapper(tool: string): string {
  const variables = CONNECTION.map((name) => `-e ${name}`).join(" ");
  return `#!/bin/sh\nexec docker run --rm --network host --user "$(id -u):$(id -g)" ${variables} -v "${tmpdir()}:${tmpdir()}" --entrypoint ${tool} ${IMAGE} "$@"\n`;
}

export function providePgTools(): boolean {
  if (/ 18\./.test(works("pg_dump", ["--version"])) && / 18\./.test(works("pg_restore", ["--version"]))) return true;
  if (!works("docker", ["image", "inspect", IMAGE])) return false;
  const folder = mkdtempSync(path.join(tmpdir(), "llmhub-pg-tools-"));
  for (const tool of ["pg_dump", "pg_restore"]) {
    const file = path.join(folder, tool);
    writeFileSync(file, wrapper(tool));
    chmodSync(file, 0o755);
  }
  process.env.PATH = `${folder}:${process.env.PATH ?? ""}`;
  return true;
}
