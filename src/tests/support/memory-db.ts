import type { DbCall, DbHandler, DbStep } from "./recorded-db";
import { applyIncrement, matchesWhere, picked, limitOf, type TableRow } from "./db-match";

export type MemoryTable = {
  rows: () => TableRow[];
  replace: (rows: TableRow[]) => void;
  keys: string[][];
  defaults?: () => TableRow;
  relations?: Record<string, (row: TableRow) => TableRow | TableRow[] | null>;
  nested?: Record<string, (parent: TableRow, steps: DbStep[]) => void>;
  touch?: number;
};

function nestedSteps(value: unknown): DbStep[] | null {
  if (!value || typeof value !== "object" || value instanceof Date || Array.isArray(value)) return null;
  const steps = (value as { steps?: unknown }).steps;
  return Array.isArray(steps) ? (steps as DbStep[]) : null;
}

type OrderNode = { field?: string; op?: string };

function uniqueViolation(): Error {
  return Object.assign(new Error("duplicate key value violates unique constraint"), { sqlState: "23505" });
}

function noRows(): Error {
  return Object.assign(new Error("Expected at least one row, but none were returned"), { code: "RUNTIME.NO_ROWS" });
}

function ordered(rows: TableRow[], call: DbCall): TableRow[] {
  const keys = call.steps
    .filter((step) => step.method === "orderBy")
    .flatMap((step) => step.args.flatMap((arg) => (Array.isArray(arg) ? arg : [arg]))) as OrderNode[];
  if (!keys.length) return rows;
  return [...rows].sort((left, right) => {
    for (const key of keys) {
      if (!key.field) continue;
      const a = left[key.field] instanceof Date ? (left[key.field] as Date).getTime() : left[key.field];
      const b = right[key.field] instanceof Date ? (right[key.field] as Date).getTime() : right[key.field];
      if (a === b) continue;
      const direction = key.op === "desc" ? -1 : 1;
      return (a as number) < (b as number) ? -direction : direction;
    }
    return 0;
  });
}

function shaped(table: MemoryTable, row: TableRow, call: DbCall): TableRow {
  const result = picked(row, call);
  for (const step of call.steps.filter((entry) => entry.method === "include")) {
    const relation = step.args[0] as string;
    const resolve = table.relations?.[relation];
    if (resolve) result[relation] = resolve(row);
  }
  return result;
}

function snapshot(table: MemoryTable, call: DbCall): { rows: TableRow[]; targets: TableRow[] } {
  const rows = table.rows();
  return { rows, targets: rows.filter((row) => matchesWhere(row, call.where)) };
}

function collides(table: MemoryTable, candidate: TableRow, keys: string[][] = table.keys): boolean {
  return table.rows().some((row) => keys.some((key) => key.every((field) => row[field] === candidate[field])));
}

function stamped(table: MemoryTable, row: TableRow): TableRow {
  if (!("updatedAt" in row) || !(row.updatedAt instanceof Date)) return row;
  return { ...row, updatedAt: new Date(row.updatedAt.getTime() + (table.touch ?? 1)) };
}

function insert(table: MemoryTable, data: TableRow): TableRow {
  const writes: [string, DbStep[]][] = [];
  const row: TableRow = { ...(table.defaults?.() ?? {}) };
  for (const [field, value] of Object.entries(data)) {
    const steps = nestedSteps(value);
    if (steps) writes.push([field, steps]);
    else row[field] = value;
  }
  if (collides(table, row)) throw uniqueViolation();
  table.replace([...table.rows(), row]);
  for (const [field, steps] of writes) {
    const write = table.nested?.[field];
    if (!write) throw new Error(`The test database cannot write the nested ${field}`);
    write(row, steps);
  }
  return row;
}

function change(table: MemoryTable, rows: TableRow[], targets: TableRow[], data: TableRow): TableRow[] {
  const changed: TableRow[] = [];
  table.replace(
    rows.map((row) => {
      if (!targets.includes(row)) return row;
      const next = stamped(table, { ...row, ...data });
      changed.push(next);
      return next;
    }),
  );
  return changed;
}

function remove(table: MemoryTable, rows: TableRow[], targets: TableRow[]): TableRow[] {
  table.replace(rows.filter((row) => !targets.includes(row)));
  return targets;
}

function insertMany(table: MemoryTable, call: DbCall): TableRow[] {
  const options = (call.args[1] ?? {}) as { onConflict?: string; conflictOn?: string[] };
  const keys = options.conflictOn ? [options.conflictOn] : table.keys;
  const inserted: TableRow[] = [];
  for (const data of call.data as TableRow[]) {
    const row = { ...(table.defaults?.() ?? {}), ...data };
    if (collides(table, row, keys)) {
      if (options.onConflict === "skip") continue;
      throw uniqueViolation();
    }
    table.replace([...table.rows(), row]);
    inserted.push(row);
  }
  return inserted;
}

export function memoryHandlers(table: MemoryTable): Record<string, DbHandler> {
  const read = (call: DbCall) => {
    const rows = ordered(snapshot(table, call).targets, call);
    const limit = limitOf(call);
    return (limit === null ? rows : rows.slice(0, limit)).map((row) => shaped(table, row, call));
  };
  return {
    all: read,
    first: (call) => read(call)[0] ?? null,
    firstOrThrow: (call) => {
      const row = read(call)[0];
      if (!row) throw noRows();
      return row;
    },
    create: (call) => insert(table, call.data as TableRow),
    createAll: (call) => insertMany(table, call),
    createAndCount: (call) => insertMany(table, call).length,
    update: (call) => {
      const { rows, targets } = snapshot(table, call);
      const [target] = ordered(targets, call);
      return target ? (change(table, rows, [target], call.data as TableRow)[0] ?? null) : null;
    },
    updateAll: (call) => {
      const { rows, targets } = snapshot(table, call);
      return change(table, rows, targets, call.data as TableRow);
    },
    updateAndCount: (call) => {
      const { rows, targets } = snapshot(table, call);
      return change(table, rows, targets, call.data as TableRow).length;
    },
    delete: (call) => {
      const { rows, targets } = snapshot(table, call);
      return remove(table, rows, targets.slice(0, 1))[0] ?? null;
    },
    deleteAll: (call) => {
      const { rows, targets } = snapshot(table, call);
      return remove(table, rows, targets);
    },
    deleteAndCount: (call) => {
      const { rows, targets } = snapshot(table, call);
      return remove(table, rows, targets).length;
    },
    upsert: (call) => {
      const { create, update, conflictOn } = call.data as { create: TableRow; update: TableRow; conflictOn?: TableRow };
      const key = conflictOn ?? Object.fromEntries((table.keys[0] ?? []).map((field) => [field, create[field]]));
      const rows = table.rows();
      const existing = rows.find((row) => Object.entries(key).every(([field, value]) => row[field] === value));
      return existing ? change(table, rows, [existing], update)[0] : insert(table, create);
    },
    increment: (call) => {
      const [match, add, set] = call.args as [TableRow, Record<string, unknown>, Record<string, unknown> | undefined];
      const rows = table.rows();
      const targets = rows.filter((row) => matchesWhere(row, [match]));
      table.replace(
        rows.map((row) => {
          if (!targets.includes(row)) return row;
          const next = stamped(table, { ...row });
          applyIncrement(next, add, set);
          return next;
        }),
      );
      return targets.length;
    },
  };
}
