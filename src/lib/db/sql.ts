import { param } from "@prisma/orm-postgres/runtime";
import type { Expression, Functions, QueryContext } from "@prisma/orm-postgres/builder/types";
import type { OrmFunctions } from "@prisma/orm-postgres/orm-client";
import type { Contract } from "@/generated/prisma/contract";
import contractJson from "@/generated/prisma/contract.json";
import type { Queryable } from "@/lib/db/prisma";
import type { ModelName, Row, RowInput } from "@/lib/db/types";

export type Numeric = number | bigint | string;
type NumericKey<M extends ModelName> = {
  [K in keyof Row<M>]: NonNullable<Row<M>[K]> extends number | bigint | string ? K : never;
}[keyof Row<M>] &
  string;
export type Additions<M extends ModelName> = Partial<Record<NumericKey<M>, Numeric>>;
export type Assignments<M extends ModelName> = Partial<RowInput<M>>;
export type Match<M extends ModelName> = Partial<Row<M>>;

interface ColumnSpec {
  readonly codecId: string;
  readonly nullable: boolean;
}
interface Fragment {
  returns(spec: string | ColumnSpec): unknown;
}
type OrmFns = OrmFunctions<Contract>;
type FieldExpression = Parameters<OrmFns["raw"]>[1];
type UtcTimestamp = Expression<{ codecId: "pg/timestamp-date@1"; nullable: false }>;
interface RawFns {
  raw(strings: TemplateStringsArray, ...values: unknown[]): Fragment;
  and(...predicates: unknown[]): unknown;
  or(...predicates: unknown[]): unknown;
}
interface Plan {
  build(): unknown;
}
interface UpdateQuery extends Plan {
  where(predicate: (columns: Record<string, unknown>, fns: RawFns) => unknown): UpdateQuery;
  returning(...columns: string[]): Plan;
}
interface TableBuilder {
  readonly columns: Record<string, ColumnSpec>;
  update(values: (columns: Record<string, unknown>, fns: RawFns) => Record<string, unknown>): UpdateQuery;
}
interface CreateAllCollection {
  createAll(rows: readonly unknown[], options: { onConflict: "skip"; conflictOn?: readonly string[] }): PromiseLike<unknown[]>;
}
type Runner = {
  execute(plan: unknown): Promise<{ affectedRows: number }>;
  query(plan: unknown): PromiseLike<unknown[]>;
};

const NUMERIC_CODECS = new Set(["pg/int2@1", "pg/int4@1", "pg/int8@1", "pg/numeric@1", "pg/float4@1", "pg/float8@1"]);

const UPDATED_FIELDS = (() => {
  const fields = new Map<string, string[]>();
  for (const entry of contractJson.execution.mutations.defaults as { onUpdate?: unknown; ref: { entry: string; field: string } }[]) {
    if (!entry.onUpdate) continue;
    fields.set(entry.ref.entry, [...(fields.get(entry.ref.entry) ?? []), entry.ref.field]);
  }
  return fields;
})();

function tableOf(q: Queryable, model: ModelName): TableBuilder {
  return (q.sql.public as unknown as Record<string, TableBuilder>)[model];
}

function runner(q: Queryable): Runner {
  return q as unknown as Runner;
}

function columnOf(table: TableBuilder, model: string, column: string): ColumnSpec {
  const spec = table.columns[column];
  if (!spec) throw new Error(`Unknown column ${model}.${column}`);
  return spec;
}

function bound(spec: ColumnSpec, value: unknown): unknown {
  if (value === null) return param(null, { codecId: spec.codecId });
  if (spec.codecId === "pg/int8@1" && typeof value === "number") return param(BigInt(value), { codecId: spec.codecId });
  if (spec.codecId === "pg/numeric@1" && typeof value !== "string") return param(String(value), { codecId: spec.codecId });
  return param(value, { codecId: spec.codecId });
}

function delta(spec: ColumnSpec, model: string, column: string, value: Numeric): unknown {
  if (!NUMERIC_CODECS.has(spec.codecId)) throw new Error(`${model}.${column} is not numeric`);
  return bound(spec, value);
}

function matching(table: TableBuilder, model: string, match: Record<string, unknown>, columns: Record<string, unknown>, fns: RawFns): unknown {
  const conditions = Object.entries(match)
    .filter(([, value]) => value !== undefined)
    .map(([column, value]) => {
      const spec = columnOf(table, model, column);
      return value === null
        ? fns.raw`${columns[column]} IS NULL`.returns("pg/bool@1")
        : fns.raw`${columns[column]} = ${bound(spec, value)}`.returns("pg/bool@1");
    });
  if (!conditions.length) throw new Error(`Refusing an unfiltered update of ${model}`);
  return conditions.length === 1 ? conditions[0] : fns.and(...conditions);
}

function updatePlan<M extends ModelName>(q: Queryable, model: M, match: Match<M>, add: Additions<M>, set: Assignments<M>): UpdateQuery {
  const table = tableOf(q, model);
  const assigned = set as Record<string, unknown>;
  const touched = Object.fromEntries(
    (UPDATED_FIELDS.get(model) ?? []).filter((field) => !(field in assigned)).map((field) => [field, new Date()]),
  );
  return table
    .update((columns, fns) => {
      const values: Record<string, unknown> = {};
      for (const [column, value] of Object.entries(add as Record<string, Numeric | undefined>)) {
        if (value === undefined) continue;
        const spec = columnOf(table, model, column);
        values[column] = fns.raw`${columns[column]} + ${delta(spec, model, column, value)}`.returns(spec);
      }
      for (const [column, value] of Object.entries({ ...touched, ...assigned })) {
        if (value === undefined) continue;
        const spec = columnOf(table, model, column);
        values[column] = fns.raw`${bound(spec, value)}`.returns(spec);
      }
      if (!Object.keys(values).length) throw new Error(`Nothing to update on ${model}`);
      return values;
    })
    .where((columns, fns) => matching(table, model, match as Record<string, unknown>, columns, fns));
}

async function increment<M extends ModelName>(
  q: Queryable,
  model: M,
  match: Match<M>,
  add: Additions<M>,
  set: Assignments<M> = {},
): Promise<number> {
  const { affectedRows } = await runner(q).execute(updatePlan(q, model, match, add, set).build());
  return affectedRows;
}

async function incrementReturning<M extends ModelName, K extends keyof Row<M> & string>(
  q: Queryable,
  model: M,
  match: Match<M>,
  add: Additions<M>,
  set: Assignments<M>,
  columns: readonly K[],
): Promise<Pick<Row<M>, K>[]> {
  const rows = await runner(q).query(
    updatePlan(q, model, match, add, set)
      .returning(...columns)
      .build(),
  );
  return rows as Pick<Row<M>, K>[];
}

async function upsertIncrement<M extends ModelName>(
  q: Queryable,
  model: M,
  input: { create: RowInput<M>; conflictOn: Match<M>; set?: Assignments<M>; add: Additions<M> },
): Promise<"created" | "updated"> {
  const collection = (q.orm.public as unknown as Record<string, CreateAllCollection>)[model];
  const created = await collection.createAll([input.create], { onConflict: "skip", conflictOn: Object.keys(input.conflictOn) });
  if (created.length) return "created";
  await increment(q, model, input.conflictOn, input.add, input.set ?? {});
  return "updated";
}

function arrayHas(fns: OrmFns, field: FieldExpression, value: string) {
  return fns.raw`${field} @> ARRAY[${value}]::text[]`.returns("pg/bool@1");
}

function arrayHasSome(fns: OrmFns, field: FieldExpression, values: readonly string[]) {
  if (!values.length) return fns.raw`false`.returns("pg/bool@1");
  const predicates = values.map((value) => arrayHas(fns, field, value));
  return predicates.length === 1 ? predicates[0] : fns.or(...predicates);
}

function arrayIsEmpty(fns: OrmFns, field: FieldExpression) {
  return fns.raw`cardinality(${field}) = 0`.returns("pg/bool@1");
}

function arrayIsNotEmpty(fns: OrmFns, field: FieldExpression) {
  return fns.raw`cardinality(${field}) > 0`.returns("pg/bool@1");
}

function utcDayOf(fns: Pick<Functions<QueryContext>, "raw">, timestamp: UtcTimestamp) {
  return fns.raw`${timestamp}::date`.returns("pg/date-string@1");
}

export const atomic = { increment, incrementReturning, upsertIncrement };
export const arrays = { has: arrayHas, hasSome: arrayHasSome, isEmpty: arrayIsEmpty, isNotEmpty: arrayIsNotEmpty };
export const dates = { utcDay: utcDayOf };
