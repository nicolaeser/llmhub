import type { JsonMap } from "@/types/gateway";
import type { MediaMeasure, MediaModelSpec, MediaOperation, MediaRateMatch } from "@/types/media";

const SIZE = /^(\d{2,5})x(\d{2,5})$/;

function record(value: unknown): JsonMap | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

function positive(value: unknown): number {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number > 0 ? number : 0;
}

function label(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function resolutionOfSize(size: string): string {
  const match = SIZE.exec(size);
  if (!match) return "";
  const short = Math.min(Number(match[1]), Number(match[2]));
  return short === 2160 ? "4k" : `${short}p`;
}

function first<T>(values: T[], empty: T): T {
  return values.find((value) => value !== empty) ?? empty;
}

export function measureVideo(operation: MediaOperation, body: JsonMap, json: unknown, spec: MediaModelSpec | null): MediaMeasure {
  const answer = record(json) ?? {};
  const answered = positive(answer.seconds) || positive(answer.duration);
  const requested = positive(body.seconds) || positive(body.duration);
  const fallback = spec?.defaults.seconds ?? 0;
  const seconds = answered || requested || fallback;
  const size = first([label(answer.size), label(body.size), label(spec?.defaults.size)], "");
  const resolution = first(
    [label(answer.resolution), label(body.resolution), resolutionOfSize(size), label(spec?.defaults.resolution)],
    "",
  );
  const match: MediaRateMatch = { ...(size ? { size } : {}), ...(resolution ? { resolution } : {}) };
  const estimated = !answered && !requested;
  if (!seconds) return { operation, quantities: [{ unit: "request", quantity: 1 }], estimated: true };
  return {
    operation,
    quantities: [{ unit: "second", quantity: seconds, ...(Object.keys(match).length ? { match } : {}) }],
    ...(estimated ? { estimated: true } : {}),
  };
}
