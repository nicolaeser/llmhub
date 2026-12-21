export type VectorErrorKind = "unreachable" | "extension_missing" | "schema_missing" | "timeout" | "other";

export type VectorErrorInfo = { kind: VectorErrorKind; code: string };

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "57P01",
  "57P02",
  "57P03",
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "28000",
  "28P01",
  "3D000",
]);

const EXTENSION_CODES = new Set(["0A000", "58P01", "42501", "42704", "42883"]);

const SCHEMA_CODES = new Set(["42P01", "3F000"]);

const CODE_PATTERN = /^[A-Z0-9_]{1,32}$/;

export class VectorUnavailable extends Error {
  constructor(
    readonly reason: "unconfigured" | "circuit_open" | "extension_outdated",
    readonly code = "",
  ) {
    super(reason);
  }
}

export class VectorAbort extends Error {
  constructor(readonly reason: "file_changed") {
    super(reason);
  }
}

function codeOf(err: unknown): string {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string" && CODE_PATTERN.test(err.code)) {
    return err.code;
  }
  return "";
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : "";
}

export function classifyVectorError(err: unknown): VectorErrorInfo {
  if (err instanceof VectorUnavailable) {
    return {
      kind: err.reason === "extension_outdated" ? "extension_missing" : "unreachable",
      code: err.code || err.reason.toUpperCase(),
    };
  }
  const code = codeOf(err);
  if (NETWORK_CODES.has(code)) return { kind: "unreachable", code };
  if (code === "57014") return { kind: "timeout", code };
  if (EXTENSION_CODES.has(code)) return { kind: "extension_missing", code };
  if (SCHEMA_CODES.has(code)) return { kind: "schema_missing", code };
  const message = messageOf(err);
  if (/timeout|timed out|connection terminated|not queryable|ECONNREFUSED/i.test(message)) {
    return { kind: "unreachable", code: code || "CONNECTION_FAILED" };
  }
  return { kind: "other", code: code || "VECTOR_DB_ERROR" };
}
