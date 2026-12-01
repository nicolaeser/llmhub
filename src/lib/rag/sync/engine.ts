import { createHash } from "node:crypto";
import { pathSelected, recordOf, stringsOf, syncableName, textOf } from "@/lib/rag/sync/files";
import { SyncError, syncCodeOf } from "@/lib/rag/sync/http";
import type { Prisma } from "@/generated/prisma/client";
import type { SourceRunContext, SourceRunResult, SourceStats } from "@/types/knowledge";
import type { ConnectorContext, JsonState, SyncConnector, SyncCursor, SyncItem } from "@/types/knowledge-sync";

export const HEARTBEAT_MS = 30_000;
export const RUN_BUDGET_MS = 15 * 60_000;
export const RUN_BUDGET_BYTES = 2 * 1024 * 1024 * 1024;
export const RUN_BUDGET_REQUESTS = 20_000;

const FATAL_FETCH = new Set(["CONNECTION_NEEDS_AUTH", "CONNECTION_RATE_LIMITED", "CONNECTION_URL_BLOCKED"]);

export type SyncFilters = { include: string[]; exclude: string[]; fileBytes: number };

export function seenKey(externalId: string): string {
  return createHash("sha256").update(externalId).digest("base64url").slice(0, 16);
}

export function parseCursor(raw: unknown): SyncCursor {
  const rec = recordOf(raw);
  const list = rec.list === undefined ? null : (rec.list as JsonState);
  return {
    mode: rec.mode === "delta" ? "delta" : "full",
    list,
    seen: stringsOf(rec.seen),
    delta: textOf(rec.delta) || null,
  };
}

export function filtersOf(config: Record<string, unknown>, maxBytes: number): SyncFilters {
  const mb = typeof config.maxFileMb === "number" && config.maxFileMb > 0 ? config.maxFileMb : 25;
  return {
    include: stringsOf(config.include),
    exclude: stringsOf(config.exclude),
    fileBytes: Math.min(maxBytes, Math.floor(mb * 1024 * 1024)),
  };
}

export function itemSelected(item: SyncItem, filters: SyncFilters): boolean {
  return syncableName(item.name) && pathSelected(item.path, filters.include, filters.exclude);
}

function emptyRunStats(): SourceStats {
  return { discovered: 0, added: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, failed: 0 };
}

function fatalFetch(err: unknown): boolean {
  const code = syncCodeOf(err);
  if (!code) return !(err instanceof SyncError);
  if (FATAL_FETCH.has(code)) return true;
  if (code === "CONNECTION_REJECTED") return err instanceof SyncError && err.status === 401;
  return code === "CONNECTION_UNREACHABLE" && err instanceof SyncError && err.status === 0;
}

function toJson(cursor: SyncCursor): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(cursor)) as Prisma.InputJsonValue;
}

export async function runConnector(input: {
  connector: SyncConnector;
  connection: ConnectorContext;
  run: SourceRunContext;
  source: Record<string, unknown>;
  filters: SyncFilters;
  autoRemove: boolean;
  deadline: number;
  now?: () => number;
}): Promise<SourceRunResult> {
  const { connector, connection, run, source, filters, autoRemove } = input;
  const now = input.now ?? Date.now;
  const stored = parseCursor(run.source.cursor);
  const resuming = stored.list !== null;
  let mode: SyncCursor["mode"] = resuming ? stored.mode : connector.delta && stored.delta ? "delta" : "full";
  let deltaToken = mode === "delta" ? stored.delta : null;
  const seen = new Set(resuming && mode === "full" ? stored.seen : []);
  const known = await run.known();
  const stats = emptyRunStats();
  let state: JsonState = resuming ? stored.list : null;
  let lastBeat = now();

  const cursorAt = (list: JsonState): SyncCursor => ({ mode, list, seen: mode === "full" ? [...seen] : [], delta: deltaToken ?? stored.delta });

  const checkpoint = async (list: JsonState, more: boolean): Promise<SourceRunResult> => {
    const cursor = toJson(cursorAt(list));
    await run.saveCursor(cursor);
    return { stats, cursor, more };
  };

  const alive = async (): Promise<boolean> => {
    if (run.signal.aborted) return false;
    if (now() - lastBeat < HEARTBEAT_MS) return true;
    lastBeat = now();
    return run.heartbeat();
  };

  const overBudget = () => now() >= input.deadline;

  const failWith = async (list: JsonState, err: unknown): Promise<never> => {
    await run.saveCursor(toJson(cursorAt(list)));
    throw err;
  };

  let nextDelta: string | null = null;
  for (;;) {
    if (!(await alive())) return checkpoint(state, false);
    if (overBudget()) return checkpoint(state, true);
    let page;
    try {
      page = await connector.listPage(connection, source, state, deltaToken);
    } catch (err) {
      const code = syncCodeOf(err);
      if (code === "SYNC_GONE" && mode === "delta") {
        mode = "full";
        deltaToken = null;
        state = null;
        seen.clear();
        continue;
      }
      if (code === "SYNC_BUDGET_EXCEEDED") return checkpoint(state, !run.signal.aborted);
      return failWith(state, err);
    }
    for (const item of page.items) {
      stats.discovered += 1;
      if (!itemSelected(item, filters)) {
        stats.skipped += 1;
        if (mode === "delta" && autoRemove && known.has(item.externalId)) {
          stats.removed += await run.remove([item.externalId]);
          known.delete(item.externalId);
        }
        continue;
      }
      seen.add(seenKey(item.externalId));
      const prior = known.get(item.externalId);
      if (prior && prior.remoteVersion && prior.remoteVersion === item.version) {
        stats.unchanged += 1;
        continue;
      }
      if (item.size !== null && item.size > filters.fileBytes) {
        stats.skipped += 1;
        continue;
      }
      if (!(await alive())) return checkpoint(state, false);
      if (overBudget()) return checkpoint(state, true);
      let document;
      try {
        document = await connector.fetch(connection, source, item);
      } catch (err) {
        const code = syncCodeOf(err);
        if (code === "SYNC_BUDGET_EXCEEDED") return checkpoint(state, !run.signal.aborted);
        if (fatalFetch(err)) return failWith(state, err);
        stats[code === "SYNC_TOO_LARGE" ? "skipped" : "failed"] += 1;
        continue;
      }
      if (document.payload.byteLength > filters.fileBytes) {
        stats.skipped += 1;
        continue;
      }
      try {
        const outcome = await run.upsert({
          externalId: item.externalId,
          filename: document.filename,
          title: document.title,
          contentType: document.contentType,
          payload: document.payload,
          remoteVersion: item.version,
        });
        stats[outcome] += 1;
      } catch (err) {
        return failWith(state, err);
      }
    }
    const gone = (page.removed ?? []).filter((id) => known.has(id));
    if (gone.length && autoRemove) {
      stats.removed += await run.remove(gone);
      for (const id of gone) known.delete(id);
    }
    if (page.next === null) {
      nextDelta = page.delta ?? null;
      break;
    }
    state = page.next;
  }

  if (mode === "full" && autoRemove && seen.size > 0) {
    const missing = [...known.keys()].filter((id) => !seen.has(seenKey(id)));
    if (missing.length) stats.removed += await run.remove(missing);
  }
  const cursor = toJson({ mode: "full", list: null, seen: [], delta: connector.delta ? (nextDelta ?? deltaToken) : null });
  return { stats, cursor, more: false };
}
