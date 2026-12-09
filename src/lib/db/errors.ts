const UNIQUE_VIOLATION = "23505";
const FOREIGN_KEY_VIOLATION = "23503";
const SERIALIZATION_FAILURE = "40001";
const DEADLOCK_DETECTED = "40P01";

function ownString(value: unknown, key: string): string | null {
  if (!value || typeof value !== "object" || !(key in value)) return null;
  const member: unknown = (value as Record<string, unknown>)[key];
  return typeof member === "string" ? member : null;
}

function causes(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current && typeof current === "object" && chain.length < 5) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

export function sqlStateOf(error: unknown): string | null {
  for (const link of causes(error)) {
    const state = ownString(link, "sqlState");
    if (state) return state;
  }
  return null;
}

export function violatedConstraint(error: unknown): string | null {
  for (const link of causes(error)) {
    const constraint = ownString(link, "constraint");
    if (constraint) return constraint;
  }
  return null;
}

export function errorCode(error: unknown): string | null {
  for (const link of causes(error)) {
    const code = ownString(link, "code");
    if (code?.includes(".")) return code;
  }
  return null;
}

export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (sqlStateOf(error) !== UNIQUE_VIOLATION) return false;
  return constraint === undefined || violatedConstraint(error) === constraint;
}

export function isForeignKeyViolation(error: unknown): boolean {
  return sqlStateOf(error) === FOREIGN_KEY_VIOLATION;
}

export function isSerializationFailure(error: unknown): boolean {
  const state = sqlStateOf(error);
  return state === SERIALIZATION_FAILURE || state === DEADLOCK_DETECTED;
}

export function isNoRows(error: unknown): boolean {
  return errorCode(error) === "RUNTIME.NO_ROWS";
}

export function isTransactionTimeout(error: unknown): boolean {
  return errorCode(error) === "RUNTIME.TRANSACTION_TIMEOUT";
}
