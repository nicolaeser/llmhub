import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { Prisma } from "@/generated/prisma/client";
import { asRecord } from "@/lib/gateway/core";
import type { SourceStats } from "@/types/knowledge";

export const CURSOR_VERSION = 1;
export const MAX_QUEUE = 20_000;

const HASH_CHARS = 10;
const MAX_INFLATED_BYTES = 16_000_000;

export type QueueItem = { url: string; depth: number };

export type CrawlProgress = {
  key: string;
  startedAt: number;
  queue: QueueItem[];
  seen: Set<string>;
  reached: Set<string>;
  kept: Set<string>;
  fetched: number;
  truncated: boolean;
  discover: boolean;
  startOk: boolean;
  stats: SourceStats;
};

export function urlHash(url: string): string {
  return createHash("sha256").update(url).digest("base64url").slice(0, HASH_CHARS);
}

function packHashes(values: Set<string>): string {
  return [...values].join("");
}

function unpackHashes(value: unknown): Set<string> {
  const text = typeof value === "string" ? value : "";
  const found = new Set<string>();
  for (let at = 0; at + HASH_CHARS <= text.length; at += HASH_CHARS) found.add(text.slice(at, at + HASH_CHARS));
  return found;
}

function packQueue(queue: QueueItem[]): string {
  const rows = queue.slice(0, MAX_QUEUE).map((item) => `${item.depth} ${item.url}`);
  return deflateRawSync(Buffer.from(rows.join("\n"), "utf8")).toString("base64");
}

function unpackQueue(value: unknown): QueueItem[] | null {
  if (typeof value !== "string") return null;
  try {
    const text = inflateRawSync(Buffer.from(value, "base64"), { maxOutputLength: MAX_INFLATED_BYTES }).toString("utf8");
    if (!text) return [];
    return text.split("\n").flatMap((row) => {
      const space = row.indexOf(" ");
      const depth = Number(row.slice(0, space));
      const url = row.slice(space + 1);
      return space > 0 && Number.isInteger(depth) && depth >= 0 && URL.canParse(url) ? [{ url, depth }] : [];
    });
  } catch {
    return null;
  }
}

function statsFrom(raw: unknown, empty: SourceStats): SourceStats {
  const rec = asRecord(raw) ?? {};
  const stats = { ...empty };
  for (const key of Object.keys(stats) as (keyof SourceStats)[]) {
    const value = rec[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) stats[key] = value;
  }
  return stats;
}

export function encodeProgress(progress: CrawlProgress): Prisma.InputJsonValue {
  return {
    v: CURSOR_VERSION,
    key: progress.key,
    startedAt: progress.startedAt,
    fetched: progress.fetched,
    truncated: progress.truncated,
    discover: progress.discover,
    startOk: progress.startOk,
    stats: progress.stats,
    queue: packQueue(progress.queue),
    seen: packHashes(progress.seen),
    reached: packHashes(progress.reached),
    kept: packHashes(progress.kept),
  };
}

export function decodeProgress(raw: unknown, key: string, empty: SourceStats): CrawlProgress | null {
  const rec = asRecord(raw);
  if (!rec || rec.v !== CURSOR_VERSION || rec.key !== key) return null;
  const queue = unpackQueue(rec.queue);
  if (!queue) return null;
  return {
    key,
    startedAt: typeof rec.startedAt === "number" ? rec.startedAt : Date.now(),
    queue,
    seen: unpackHashes(rec.seen),
    reached: unpackHashes(rec.reached),
    kept: unpackHashes(rec.kept),
    fetched: typeof rec.fetched === "number" && rec.fetched >= 0 ? rec.fetched : 0,
    truncated: rec.truncated === true,
    discover: rec.discover === true,
    startOk: rec.startOk === true,
    stats: statsFrom(rec.stats, empty),
  };
}

export function finishedCursor(finishedAt: number): Prisma.InputJsonValue {
  return { v: CURSOR_VERSION, done: true, finishedAt };
}

export function configKey(config: unknown): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("base64url").slice(0, 16);
}
