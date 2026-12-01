import type { DbCall, DbHandler } from "./recorded-db";

type Filter = { field?: string; op?: string; args?: unknown[] } & Record<string, unknown>;
type SettingRow = { key: string; value: string };

function matches(row: SettingRow, filter: Filter): boolean {
  if (typeof filter.field === "string" && typeof filter.op === "string") {
    const value = row[filter.field as keyof SettingRow];
    if (filter.op === "eq") return value === filter.args?.[0];
    if (filter.op === "in") return (filter.args?.[0] as unknown[]).includes(value);
    if (filter.op === "lt") return value < String(filter.args?.[0]);
    throw new Error(`Unsupported Setting filter ${filter.op}`);
  }
  return Object.entries(filter).every(([field, expected]) => row[field as keyof SettingRow] === expected);
}

function selected(rows: Map<string, string>, call: DbCall): SettingRow[] {
  return [...rows]
    .map(([key, value]) => ({ key, value }))
    .filter((row) => (call.where as Filter[]).every((filter) => matches(row, filter)));
}

export function settingTable(rows: Map<string, string>, onWrite?: (rows: Map<string, string>) => void): Record<string, DbHandler> {
  return {
    all: (call) => selected(rows, call),
    first: (call) => selected(rows, call)[0] ?? null,
    upsert: (call) => {
      const { create, update } = call.data as { create: SettingRow; update: { value?: string } };
      const value = rows.has(create.key) ? (update.value ?? rows.get(create.key)!) : create.value;
      rows.set(create.key, value);
      onWrite?.(rows);
      return { key: create.key, value };
    },
    createAndCount: (call) => {
      let created = 0;
      for (const row of call.data as SettingRow[]) {
        if (rows.has(row.key)) continue;
        rows.set(row.key, row.value);
        created += 1;
      }
      return created;
    },
    updateAndCount: (call) => {
      const { value } = call.data as { value: string };
      const targets = selected(rows, call);
      for (const row of targets) rows.set(row.key, value);
      return targets.length;
    },
    deleteAndCount: (call) => {
      const targets = selected(rows, call);
      for (const row of targets) rows.delete(row.key);
      return targets.length;
    },
  };
}
