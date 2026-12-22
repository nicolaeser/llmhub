import process from "node:process";
import { parseCommand, USAGE, type BackupCommand } from "./arguments";

function parsed(): BackupCommand | null {
  try {
    return parseCommand(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n`);
    return null;
  }
}

const command = parsed();
if (!command) {
  process.stderr.write(`${USAGE}\n`);
  process.exit(64);
}

const { messageOf, runCommand } = await import("./commands");
try {
  await runCommand(command);
  process.exit(0);
} catch (err) {
  process.stderr.write(`${messageOf(err)}\n`);
  process.exit(1);
}
