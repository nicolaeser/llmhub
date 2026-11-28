import { createHash } from "node:crypto";
import { SizedLru } from "@/lib/utils/sized-lru";

export const INSTRUCTION_REFUSAL_TTL_MS = 7 * 24 * 3_600_000;
const FINGERPRINT_CHARS = 512;
const REMEMBERED_REFUSALS = 256;

const refusedAt = new SizedLru<number>(REMEMBERED_REFUSALS);

function fingerprint(instructions: string): string {
  return createHash("sha256").update(instructions.slice(0, FINGERPRINT_CHARS)).digest("base64url");
}

export function instructionsRefused(instructions: string, now = Date.now()): boolean {
  if (!instructions) return false;
  const at = refusedAt.get(fingerprint(instructions));
  return at !== undefined && now - at < INSTRUCTION_REFUSAL_TTL_MS;
}

export function rememberRefusedInstructions(instructions: string, now = Date.now()): boolean {
  if (!instructions) return false;
  refusedAt.set(fingerprint(instructions), now, 1);
  return true;
}

export function forgetRefusedInstructions(instructions?: string): void {
  if (instructions === undefined) refusedAt.clear();
  else refusedAt.delete(fingerprint(instructions));
}
