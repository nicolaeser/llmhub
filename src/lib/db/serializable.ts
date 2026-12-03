import "server-only";
import db, { SERIALIZABLE, type Tx } from "@/lib/db/prisma";
import { isSerializationFailure } from "@/lib/db/errors";

const SERIALIZABLE_ATTEMPTS = 3;
const RETRY_JITTER_MS = 25;

export function isSerializableConflict(error: unknown): boolean {
  return isSerializationFailure(error);
}

export async function withSerializableRetry<T>(operation: (tx: Tx) => Promise<T>, attempts = SERIALIZABLE_ATTEMPTS): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await db.transaction(operation, SERIALIZABLE);
    } catch (error) {
      if (attempt >= attempts || !isSerializableConflict(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * RETRY_JITTER_MS * attempt));
    }
  }
}
