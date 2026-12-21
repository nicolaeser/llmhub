import type { LogLevel, LogMeta } from "@/types/logging";

const MAX_ERROR_TEXT = 300;

export function writeLogLine(level: LogLevel, event: string, meta?: LogMeta): void {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...meta,
  });
  if (level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
}

export function errorSummary(text: string): string {
  const summary =
    text
      .split("\n")
      .map((part) => part.trim())
      .find(Boolean) ?? "";
  return summary.slice(0, MAX_ERROR_TEXT);
}

export function errorReason(text: string): string {
  const lines = text
    .split("\n")
    .map((part) => part.trim())
    .filter(Boolean);
  const [heading = "", ...rest] = lines;
  const detail = rest.at(-1) ?? "";
  const reason = heading.endsWith(":") && detail && !detail.includes('"') ? `${heading} ${detail}` : heading;
  return reason.slice(0, MAX_ERROR_TEXT);
}

export function errorFields(err: unknown): LogMeta {
  const text = err instanceof Error ? err.message : String(err);
  const code = err !== null && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
  return {
    errName: err instanceof Error ? err.name : typeof err,
    err: errorReason(text),
    ...(typeof code === "string" ? { errCode: code } : {}),
  };
}
