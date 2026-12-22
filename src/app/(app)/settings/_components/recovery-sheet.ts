import type { BackupsView } from "@/types/backup";

const SAFE = /^[A-Za-z0-9._:/@-]+$/;

function argument(value: string): string {
  return SAFE.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

export function restoreCommand(view: BackupsView): string {
  const { bucket, endpoint, region, prefix, addressing } = view.settings.storage;
  const flags = Object.entries({ bucket, endpoint, region, prefix, addressing })
    .filter(([, value]) => value)
    .map(([name, value]) => `--${name} ${argument(value)}`);
  return `docker compose run --rm --no-deps app node backup/backup.mjs restore latest ${flags.join(" ")}`;
}

export function recoverySheet(view: BackupsView, text: { title: string; keep: string; steps: string; after: string }): string {
  return [
    text.title,
    "",
    text.keep,
    "",
    text.steps,
    "",
    "docker compose stop",
    "docker compose up -d --wait postgres",
    restoreCommand(view),
    "docker compose up -d",
    "",
    text.after,
    "",
  ].join("\n");
}
