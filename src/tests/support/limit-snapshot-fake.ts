import type { DbCall, DbHandler } from "./recorded-db";
import { applyIncrement, matchesCondition, matchesWhere, picked, type TableRow } from "./db-match";

type Row = TableRow & { providerId: string };
type Provider = (providerId: string) => TableRow | null;

export const snapshotRows = new Map<string, Row>();

function defaults(providerId: string): Row {
  return {
    providerId,
    limits: null,
    resets: null,
    resetsAt: null,
    error: "",
    fetchedAt: null,
    checkedAt: null,
    nextAt: new Date(),
    retryAt: null,
    failures: 0,
    loginVersion: -1,
    leaseUntil: null,
    leaseToken: "",
    version: 0,
    kickoffAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

export function seedSnapshot(providerId: string, fields: Record<string, unknown> = {}): void {
  snapshotRows.set(providerId, { ...defaults(providerId), ...fields });
}

function failure(message: string, sqlState: string): Error {
  return Object.assign(new Error(message), { sqlState });
}

function insert(item: Row, provider: Provider): boolean {
  if (snapshotRows.has(item.providerId)) return false;
  if (provider(item.providerId) === null) throw failure("Foreign key constraint failed", "23503");
  snapshotRows.set(item.providerId, { ...defaults(item.providerId), ...item });
  return true;
}

function write(row: Row, add: Record<string, unknown>, set: Record<string, unknown>): void {
  applyIncrement(row, add, set);
  row.updatedAt = new Date();
}

export function limitSnapshotModel(provider: Provider = () => ({})): Record<string, DbHandler> {
  const related = (relation: string, row: TableRow) => (relation === "provider" ? provider(row.providerId as string) : row[relation]);
  const matching = (call: DbCall) => [...snapshotRows.values()].filter((row) => matchesWhere(row, call.where, related));
  return {
    createAndCount: (call) => {
      const items = call.args[0] as Row[];
      const skip = (call.args[1] as { onConflict?: string } | undefined)?.onConflict === "skip";
      let count = 0;
      for (const item of items) {
        if (insert(item, provider)) count += 1;
        else if (!skip) throw failure("Unique constraint failed", "23505");
      }
      return count;
    },
    first: (call) => {
      const row = matching(call)[0];
      return row ? picked(row, call) : null;
    },
    all: (call) =>
      matching(call).map((row) => {
        const include = call.steps.some((step) => step.method === "include" && step.args[0] === "provider");
        return { ...picked(row, call), ...(include ? { provider: provider(row.providerId) } : {}) };
      }),
    updateAndCount: (call) => {
      const rows = matching(call);
      for (const row of rows) write(row, {}, call.data as Record<string, unknown>);
      return rows.length;
    },
    increment: (call) => {
      const [match, add, set] = call.args as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>?];
      const rows = [...snapshotRows.values()].filter((row) => matchesCondition(row, match));
      for (const row of rows) write(row, add, set ?? {});
      return rows.length;
    },
    upsertIncrement: (call) => {
      const [input] = call.args as [
        { create: Row; conflictOn: Record<string, unknown>; set?: Record<string, unknown>; add: Record<string, unknown> },
      ];
      if (insert(input.create, provider)) return "created";
      const row = snapshotRows.get(input.create.providerId)!;
      write(row, input.add, input.set ?? {});
      return "updated";
    },
  };
}
