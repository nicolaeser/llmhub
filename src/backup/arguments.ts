import { parseArgs } from "node:util";
import type { StorageFlags } from "@/types/backup";

export const COMMANDS = ["create", "list", "verify", "restore"] as const;

export type BackupCommand = {
  command: (typeof COMMANDS)[number];
  name: string;
  into: string;
  yes: boolean;
  storage: StorageFlags | null;
};

export const USAGE = `Usage: node backup/backup.mjs <command>

  create                    back up the database now
  list                      list the stored backups
  verify [name|latest]      download a backup and check it completely
  restore [name|latest]     replace the database with a backup; the current one is kept under another name
    --into <database>       restore into a new database instead and leave the current one alone
    --yes                   do not ask for confirmation

The storage comes from Settings > Backups. When the database is lost, name it instead:
    --bucket <name> [--endpoint <url>] [--region <name>] [--prefix <path>] [--addressing auto|path|virtual-hosted|domain]
The access key is then asked for, or read from S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY without a terminal.`;

export function parseCommand(argv: readonly string[]): BackupCommand | null {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      into: { type: "string", default: "" },
      yes: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
      bucket: { type: "string", default: "" },
      endpoint: { type: "string", default: "" },
      region: { type: "string", default: "" },
      prefix: { type: "string", default: "" },
      addressing: { type: "string", default: "" },
    },
  });
  const command = COMMANDS.find((item) => item === positionals[0]);
  if (!command || values.help || positionals.length > 2) return null;
  const { bucket, endpoint, region, prefix, addressing } = values;
  return {
    command,
    name: positionals[1] ?? "latest",
    into: values.into,
    yes: values.yes,
    storage: bucket ? { bucket, endpoint, region, prefix, addressing } : null,
  };
}
