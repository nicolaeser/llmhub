import "server-only";

import type { Condition } from "@prisma/orm-postgres/orm-client";
import db from "@/lib/db/prisma";
import { atomic } from "@/lib/db/sql";
import type { ResultType, RowInput } from "@/lib/db/types";
import { asRecord } from "@/lib/gateway/core";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { runCrawlSource } from "@/lib/rag/crawl/runner";
import {
  knownSourceDocuments,
  removeAllSourceDocuments,
  removeSourceDocuments,
  upsertSourceDocument,
} from "@/lib/rag/documents";
import { runSyncSource } from "@/lib/rag/sync/runner";
import type {
  ConnectionProvider,
  KnowledgeSourceRow,
  KnowledgeSourceView,
  SourceInput,
  SourceKind,
  SourcePatch,
  SourceRunner,
  SourceSchedule,
  SourceStats,
  SourceStatus,
} from "@/types/knowledge";

export const SOURCE_KINDS = ["crawl", "sync"] as const satisfies readonly SourceKind[];
export const SOURCE_SCHEDULES = ["manual", "daily", "weekly", "monthly"] as const satisfies readonly SourceSchedule[];
export const MAX_STORE_SOURCES = 200;

const DAY_MS = 86_400_000;
const LEASE_MS = 5 * 60_000;
const MAX_RUN_MS = 20 * 60_000;
const MAX_ATTEMPTS = 3;
const RETRY_MS = 10 * 60_000;
const ERROR_CHARS = 500;
const CONCURRENCY = 1;
const STATE_KEY = Symbol.for("llmhub.rag.sources");

const RUNNERS: Record<SourceKind, SourceRunner> = { crawl: runCrawlSource, sync: runSyncSource };

const SCHEDULE_MS: Record<SourceSchedule, number | null> = {
  manual: null,
  daily: DAY_MS,
  weekly: 7 * DAY_MS,
  monthly: 30 * DAY_MS,
};

function sourcesWithNames() {
  return db.orm.public.KnowledgeSource.include("connection", (connection) => connection.select("name", "provider")).include(
    "files",
    (files) => files.count(),
  );
}

type SourceWithNames = ResultType<ReturnType<typeof sourcesWithNames>>;
type SourceChanges = { -readonly [K in keyof RowInput<"KnowledgeSource">]?: RowInput<"KnowledgeSource">[K] };

export function isSourceKind(value: unknown): value is SourceKind {
  return SOURCE_KINDS.includes(value as SourceKind);
}

export function scheduleOf(value: unknown): SourceSchedule {
  return SOURCE_SCHEDULES.includes(value as SourceSchedule) ? (value as SourceSchedule) : "manual";
}

export function nextRunAt(schedule: SourceSchedule, from: Date): Date | null {
  const every = SCHEDULE_MS[schedule];
  return every ? new Date(from.getTime() + every) : null;
}

export function emptyStats(): SourceStats {
  return { discovered: 0, added: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, failed: 0 };
}

export function statsOf(raw: unknown): SourceStats {
  const rec = asRecord(raw) ?? {};
  const stats = emptyStats();
  for (const key of Object.keys(stats) as (keyof SourceStats)[]) {
    const value = rec[key];
    if (typeof value === "number" && Number.isFinite(value)) stats[key] = value;
  }
  return stats;
}

function statusOf(value: string): SourceStatus {
  return value === "queued" || value === "running" || value === "failed" ? value : "idle";
}

async function creatorNames(ids: string[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter(Boolean))];
  if (!wanted.length) return new Map();
  const users = await db.orm.public.User.where((user) => user.id.in(wanted)).select("id", "username").all();
  return new Map(users.map((user) => [user.id, user.username]));
}

function toView(row: SourceWithNames, names: Map<string, string>): KnowledgeSourceView {
  return {
    id: row.id,
    storeId: row.storeId,
    folderId: row.folderId,
    connectionId: row.connectionId,
    connectionName: row.connection?.name ?? "",
    provider: (row.connection?.provider as ConnectionProvider | undefined) ?? null,
    kind: isSourceKind(row.kind) ? row.kind : "crawl",
    name: row.name,
    config: asRecord(row.config) ?? {},
    schedule: scheduleOf(row.schedule),
    autoRemove: row.autoRemove,
    autoDiscover: row.autoDiscover,
    status: statusOf(row.status),
    stats: statsOf(row.stats),
    documents: row.files,
    lastError: row.lastError,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    lastSuccessAt: row.lastSuccessAt?.toISOString() ?? null,
    nextRunAt: row.nextRunAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdByName: names.get(row.createdBy) ?? "",
    createdAt: row.createdAt.toISOString(),
  };
}

export async function sourceViews(where: { id?: string; storeIds?: string[] }): Promise<KnowledgeSourceView[]> {
  const storeIds = where.storeIds;
  const rows = await sourcesWithNames()
    .where({ id: where.id })
    .where((source, { fns }) => fns.and(...(storeIds ? [source.storeId.in(storeIds)] : [])))
    .orderBy((source) => source.createdAt.desc())
    .limit(MAX_STORE_SOURCES)
    .all();
  const names = await creatorNames(rows.map((row) => row.createdBy));
  return rows.map((row) => toView(row, names));
}

export async function sourceView(id: string): Promise<KnowledgeSourceView> {
  const [view] = await sourceViews({ id });
  if (!view) throw new Error("NOT_FOUND");
  return view;
}

async function assertPlacement(storeId: string, folderId: string | null): Promise<void> {
  if (!folderId) return;
  const folder = await db.orm.public.KnowledgeFolder.where({ id: folderId }).select("storeId").first();
  if (!folder || folder.storeId !== storeId) throw new Error("FOLDER_NOT_FOUND");
}

export async function createSource(input: SourceInput & { createdBy: string; runNow: boolean }): Promise<KnowledgeSourceRow> {
  await assertPlacement(input.storeId, input.folderId);
  const { count } = await db.orm.public.KnowledgeSource.where({ storeId: input.storeId }).aggregate((aggregate) => ({
    count: aggregate.count(),
  }));
  if (count >= MAX_STORE_SOURCES) throw new Error("SOURCE_LIMIT_REACHED");
  const now = new Date();
  const row = await db.orm.public.KnowledgeSource.create({
    storeId: input.storeId,
    folderId: input.folderId,
    connectionId: input.connectionId,
    kind: input.kind,
    name: input.name,
    config: input.config,
    schedule: input.schedule,
    autoRemove: input.autoRemove,
    autoDiscover: input.autoDiscover,
    status: input.runNow ? "queued" : "idle",
    nextRunAt: input.runNow ? now : nextRunAt(input.schedule, now),
    createdBy: input.createdBy,
  });
  if (input.runNow) kickSources();
  return row;
}

export async function updateSource(row: KnowledgeSourceRow, patch: SourcePatch): Promise<KnowledgeSourceRow> {
  if (patch.folderId !== undefined) await assertPlacement(row.storeId, patch.folderId);
  const data: SourceChanges = {};
  if (patch.folderId !== undefined) data.folderId = patch.folderId;
  if (patch.connectionId !== undefined) data.connectionId = patch.connectionId;
  if (patch.name !== undefined) data.name = patch.name;
  if (patch.config !== undefined) data.config = patch.config;
  if (patch.autoRemove !== undefined) data.autoRemove = patch.autoRemove;
  if (patch.autoDiscover !== undefined) data.autoDiscover = patch.autoDiscover;
  if (patch.schedule !== undefined && patch.schedule !== row.schedule) {
    data.schedule = patch.schedule;
    data.nextRunAt = nextRunAt(patch.schedule, row.lastRunAt ?? new Date());
  }
  if (!Object.keys(data).length) return row;
  const updated = await db.orm.public.KnowledgeSource.where({ id: row.id }).update(data);
  if (!updated) throw new Error("SOURCE_NOT_FOUND");
  return updated;
}

export async function deleteSource(row: KnowledgeSourceRow, removeDocuments: boolean): Promise<void> {
  if (removeDocuments) await removeAllSourceDocuments(row.storeId, row.id);
  await db.orm.public.KnowledgeSource.where({ id: row.id }).deleteAndCount();
}

export async function requestSourceRun(id: string): Promise<void> {
  await db.orm.public.KnowledgeSource.where({ id })
    .where((source) => source.status.in(["idle", "failed"]))
    .updateAndCount({ status: "queued", nextRunAt: new Date(), attempts: 0 });
  kickSources();
}

type ClaimFields = {
  status: { eq(value: string): Condition; in(values: string[]): Condition };
  leaseUntil: { isNull(): Condition; lt(value: Date): Condition };
  schedule: { neq(value: string): Condition };
  nextRunAt: { lte(value: Date): Condition };
};

type Logic = { and(...conditions: Condition[]): Condition; or(...conditions: Condition[]): Condition };

function claimableAt(now: Date) {
  return (source: ClaimFields, { fns }: { fns: Logic }) =>
    fns.or(
      fns.and(source.status.eq("queued"), fns.or(source.leaseUntil.isNull(), source.leaseUntil.lt(now))),
      fns.and(source.status.eq("running"), source.leaseUntil.lt(now)),
      fns.and(source.status.in(["idle", "failed"]), source.schedule.neq("manual"), source.nextRunAt.lte(now)),
    );
}

function claimable(now: Date) {
  return db.orm.public.KnowledgeSource.where(claimableAt(now));
}

async function claimNext(): Promise<KnowledgeSourceRow | null> {
  for (let tries = 0; tries < 5; tries++) {
    const now = new Date();
    const next = await claimable(now)
      .orderBy((source) => source.nextRunAt.asc())
      .select("id")
      .first();
    if (!next) return null;
    const claimed = await db.transaction(async (tx) => {
      const locked = await tx.orm.public.KnowledgeSource.where({ id: next.id })
        .where(claimableAt(now))
        .select("id")
        .forUpdate()
        .first();
      if (!locked) return 0;
      return atomic.increment(
        tx,
        "KnowledgeSource",
        { id: next.id },
        { attempts: 1 },
        { status: "running", leaseUntil: new Date(now.getTime() + LEASE_MS) },
      );
    });
    if (claimed === 1) return db.orm.public.KnowledgeSource.where({ id: next.id }).first();
  }
  return null;
}

async function settle(row: KnowledgeSourceRow, data: SourceChanges): Promise<void> {
  await db.orm.public.KnowledgeSource.where({ id: row.id, status: "running" }).updateAndCount({ ...data, leaseUntil: null });
}

async function runSource(row: KnowledgeSourceRow): Promise<void> {
  const startedAt = new Date();
  const store = await db.orm.public.VectorStore.where({ id: row.storeId }).first();
  if (!store || !isSourceKind(row.kind)) {
    await settle(row, { status: "failed", lastError: "SOURCE_KIND_UNAVAILABLE", lastRunAt: startedAt });
    return;
  }
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), MAX_RUN_MS);
  const heartbeat = async (): Promise<boolean> => {
    const renewed = await db.orm.public.KnowledgeSource.where({ id: row.id, status: "running" }).updateAndCount({
      leaseUntil: new Date(Date.now() + LEASE_MS),
    });
    if (renewed !== 1) controller.abort();
    return renewed === 1 && !controller.signal.aborted;
  };
  try {
    const result = await RUNNERS[row.kind]({
      source: row,
      store,
      signal: controller.signal,
      heartbeat,
      upsert: (document) => upsertSourceDocument(store, row, document),
      known: () => knownSourceDocuments(row.id),
      remove: (externalIds) => removeSourceDocuments(store.id, row.id, externalIds),
      saveCursor: async (cursor) => {
        await db.orm.public.KnowledgeSource.where({ id: row.id }).updateAndCount({ cursor });
      },
    });
    const finishedAt = new Date();
    await settle(row, {
      status: result.more ? "queued" : "idle",
      stats: { ...emptyStats(), ...result.stats },
      ...(result.cursor === undefined ? {} : { cursor: result.cursor }),
      lastError: "",
      attempts: 0,
      lastRunAt: finishedAt,
      ...(result.more ? { nextRunAt: finishedAt } : { lastSuccessAt: finishedAt, nextRunAt: nextRunAt(scheduleOf(row.schedule), finishedAt) }),
    });
  } catch (err) {
    const retry = row.attempts < MAX_ATTEMPTS;
    const message = err instanceof Error ? err.message : "the source run failed";
    logger.warn("rag.source_run_failed", { sourceId: row.id, kind: row.kind, ...errorFields(err) });
    const now = new Date();
    await settle(row, {
      status: "failed",
      lastError: message.slice(0, ERROR_CHARS),
      lastRunAt: now,
      nextRunAt: retry ? new Date(now.getTime() + RETRY_MS * row.attempts) : nextRunAt(scheduleOf(row.schedule), now),
      ...(retry ? {} : { attempts: 0 }),
    });
  } finally {
    clearTimeout(deadline);
  }
}

type SourceState = { running: number };

function sourceState(): SourceState {
  const g = globalThis as unknown as Record<symbol, SourceState>;
  g[STATE_KEY] ??= { running: 0 };
  return g[STATE_KEY];
}

async function drain(): Promise<void> {
  const state = sourceState();
  state.running += 1;
  try {
    for (;;) {
      const row = await claimNext();
      if (!row) return;
      await runSource(row).catch((err) => {
        logger.error("rag.source_drain_failed", { sourceId: row.id, ...errorFields(err) });
      });
    }
  } finally {
    state.running -= 1;
  }
}

export function kickSources(): void {
  for (let slot = sourceState().running; slot < CONCURRENCY; slot++) {
    void drain().catch((err) => {
      logger.error("rag.source_drain_failed", errorFields(err));
    });
  }
}

export async function runDueSources(now = new Date()): Promise<number> {
  const { count: pending } = await claimable(now).aggregate((aggregate) => ({ count: aggregate.count() }));
  if (pending) kickSources();
  return pending;
}
