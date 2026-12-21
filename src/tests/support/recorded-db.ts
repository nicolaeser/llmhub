import { arrays, atomic } from "@/lib/db/sql";
import { rollups } from "@/lib/db/rollups";

export type DbStep = { method: string; args: unknown[] };
export type DbCall = {
  model: string;
  method: string;
  args: unknown[];
  steps: DbStep[];
  where: unknown[];
  data: unknown;
};
export type DbHandler = (call: DbCall) => unknown;
type Handlers = Record<string, Record<string, DbHandler>>;
type Fragment = (collection: unknown) => unknown;

export const recordedDb = {
  calls: [] as DbCall[],
  transactions: [] as unknown[],
  base: {} as Handlers,
  handlers: {} as Handlers,
  reset(handlers: Handlers = {}): void {
    recordedDb.calls.length = 0;
    recordedDb.transactions.length = 0;
    recordedDb.handlers = handlers;
  },
  called(model: string, method?: string): DbCall[] {
    return recordedDb.calls.filter((call) => call.model === model && (method === undefined || call.method === method));
  },
};

const PASSIVE_KEYS = new Set(["then", "toJSON", "constructor", "asymmetricMatch", "$$typeof", "nodeType", "inspect"]);

function expression(node: Record<string, unknown>): unknown {
  return new Proxy(node, {
    get(target, key) {
      if (typeof key === "symbol" || key in target) return Reflect.get(target, key);
      if (PASSIVE_KEYS.has(key)) return undefined;
      return (...args: unknown[]) => expression({ on: { ...target }, op: key, args: args.map(evaluate) });
    },
  });
}

function memberRef(field: string, op: string): unknown {
  return new Proxy((...args: unknown[]) => expression({ field, op, args: args.map(evaluate) }), {
    get(target, key) {
      if (typeof key === "symbol") return Reflect.get(target, key);
      if (PASSIVE_KEYS.has(key)) return undefined;
      return Reflect.get(fieldRef(`${field}.${op}`) as object, key);
    },
  });
}

function fieldRef(field: string): unknown {
  return new Proxy(
    { field },
    {
      get(target, key) {
        if (typeof key === "symbol" || key in target) return Reflect.get(target, key);
        if (PASSIVE_KEYS.has(key)) return undefined;
        return memberRef(field, key);
      },
    },
  );
}

const fields: unknown = new Proxy({}, { get: (_target, key) => (typeof key === "symbol" ? undefined : fieldRef(key)) });

function rawTag(strings: TemplateStringsArray, ...values: unknown[]): unknown {
  return expression({ raw: strings.join("?"), values: values.map(evaluate) });
}

const fns: unknown = new Proxy(
  {},
  {
    get(_target, key) {
      if (typeof key === "symbol") return undefined;
      if (key === "raw") return rawTag;
      return (...args: unknown[]) => expression({ fn: key, args: args.map(evaluate) });
    },
  },
);

const aggregator: unknown = new Proxy(
  {},
  { get: (_target, key) => (typeof key === "symbol" ? undefined : (...args: unknown[]) => ({ aggregate: key, args })) },
);

function relationRecorder(steps: DbStep[] = []): unknown {
  return new Proxy(
    { steps },
    {
      get(target, key) {
        if (typeof key === "symbol" || key === "steps") return Reflect.get(target, key);
        if (PASSIVE_KEYS.has(key)) return undefined;
        if (key === "with") return (fragment: Fragment) => fragment(relationRecorder(target.steps));
        return (...args: unknown[]) => relationRecorder([...target.steps, { method: key, args: stepArgs(key, args) }]);
      },
    },
  );
}

function evaluate(value: unknown): unknown {
  if (typeof value !== "function") return value;
  return (value as (...args: unknown[]) => unknown)(fields, { fns, indexes: {} });
}

function evaluateData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(evaluateData);
  if (!value || typeof value !== "object" || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, member]) => [
      key,
      typeof member === "function" ? (member as (relation: unknown) => unknown)(relationRecorder()) : member,
    ]),
  );
}

const TERMINALS = new Set([
  "all",
  "first",
  "firstOrThrow",
  "create",
  "createAll",
  "createAndCount",
  "update",
  "updateAll",
  "updateAndCount",
  "delete",
  "deleteAll",
  "deleteAndCount",
  "upsert",
  "aggregate",
]);

function rowsResult(value: unknown): unknown {
  const promise = Promise.resolve(value);
  return Object.assign(promise, {
    async *[Symbol.asyncIterator]() {
      for (const row of ((await promise) as unknown[]) ?? []) yield row;
    },
  });
}

function aggregateDefault(spec: unknown): unknown {
  if (!spec || typeof spec !== "object") return {};
  return Object.fromEntries(
    Object.entries(spec).map(([key, member]) => [key, (member as { aggregate?: string }).aggregate?.startsWith("count") ? 0 : null]),
  );
}

function emptyResult(call: DbCall): unknown {
  switch (call.method) {
    case "all":
    case "groupBy":
    case "updateAll":
    case "deleteAll":
      return [];
    case "createAll":
      return Array.isArray(call.data) ? call.data : [];
    case "createAndCount":
    case "updateAndCount":
    case "deleteAndCount":
      return 0;
    case "aggregate":
      return aggregateDefault(call.data);
    case "create":
      return { id: "row-1", ...(call.data as object) };
    case "upsert":
      return { id: "row-1", ...((call.data as { create?: object }).create ?? {}) };
    case "firstOrThrow":
      throw Object.assign(new Error("Expected at least one row, but none were returned"), { code: "RUNTIME.NO_ROWS" });
    default:
      return null;
  }
}

function record(model: string, method: string, args: unknown[], steps: DbStep[]): unknown {
  const aggregate = method === "aggregate" && typeof args[0] === "function" ? (args[0] as (agg: unknown) => unknown)(aggregator) : undefined;
  const call: DbCall = {
    model,
    method: method === "aggregate" && steps.some((step) => step.method === "groupBy") ? "groupBy" : method,
    args: method === "aggregate" ? [aggregate] : args,
    steps,
    where: steps.filter((step) => step.method === "where" || step.method === "whereUnique").map((step) => step.args[0]),
    data: method === "aggregate" ? aggregate : evaluateData(args[0]),
  };
  if (method === "first" && args[0] !== undefined) call.where.push(args[0]);
  recordedDb.calls.push(call);
  const handler = recordedDb.handlers[model]?.[call.method] ?? recordedDb.base[model]?.[call.method];
  const result = Promise.resolve().then(() => (handler ? handler(call) : emptyResult(call)));
  return call.method === "all" ||
    call.method === "updateAll" ||
    call.method === "deleteAll" ||
    call.method === "createAll" ||
    call.method === "groupBy"
    ? rowsResult(result)
    : result;
}

function stepArgs(method: string, args: unknown[]): unknown[] {
  if (method === "include") {
    const [relation, refine] = args;
    return [relation, typeof refine === "function" ? (refine as (relation: unknown) => unknown)(relationRecorder()) : refine];
  }
  if (method === "orderBy") return args.map((arg) => (Array.isArray(arg) ? arg.map(evaluate) : evaluate(arg)));
  return args.map(evaluate);
}

function collection(model: string, steps: DbStep[] = []): unknown {
  return new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key === "symbol" || PASSIVE_KEYS.has(key)) return undefined;
        if (TERMINALS.has(key)) return (...args: unknown[]) => record(model, key, args, steps);
        if (key === "fragment") return (body: Fragment) => body;
        if (key === "with") return (fragment: Fragment) => fragment(collection(model, steps));
        return (...args: unknown[]) => collection(model, [...steps, { method: key, args: stepArgs(key, args) }]);
      },
    },
  );
}

function builder(table: string, steps: DbStep[] = []): unknown {
  return new Proxy(
    { table, steps },
    {
      get(target, key) {
        if (typeof key === "symbol" || key === "table" || key === "steps") return Reflect.get(target, key);
        if (PASSIVE_KEYS.has(key)) return undefined;
        if (key === "columns") return new Proxy({}, { get: (_t, column) => ({ codecId: "test/unknown@1", nullable: true, column }) });
        if (key === "build") return () => ({ table, steps });
        return (...args: unknown[]) => builder(table, [...steps, { method: key, args: args.map(evaluate) }]);
      },
    },
  );
}

function runPlan(method: "query" | "execute", plan: unknown): unknown {
  const table = (plan as { table?: string })?.table ?? "$raw";
  const steps = (plan as { steps?: DbStep[] })?.steps ?? [];
  const call: DbCall = { model: table, method, args: [plan], steps, where: [], data: plan };
  recordedDb.calls.push(call);
  const handler = recordedDb.handlers[table]?.[method] ?? recordedDb.base[table]?.[method];
  return Promise.resolve().then(() => (handler ? handler(call) : method === "query" ? [] : { affectedRows: 0 }));
}

const namespace = (factory: (name: string) => unknown) =>
  new Proxy({}, { get: (_target, key) => (typeof key === "symbol" ? undefined : factory(key)) });

const client: Record<string, unknown> = {
  orm: { public: namespace((model) => collection(model)) },
  sql: { public: namespace((table) => builder(table)) },
  raw: {
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => builder("$raw", [{ method: "sql", args: [strings.join("?"), ...values] }]),
  },
  query: (plan: unknown) => rowsResult(runPlan("query", plan)),
  execute: (plan: unknown) => runPlan("execute", plan),
  transaction: async (work: (tx: unknown) => Promise<unknown>, options?: unknown) => {
    recordedDb.transactions.push(options ?? null);
    return work(client);
  },
  connect: async () => undefined,
  close: async () => undefined,
};

function atomicRecorder(method: string, fallback: (args: unknown[]) => unknown) {
  return (_q: unknown, model: string, ...args: unknown[]) => {
    const call: DbCall = { model, method, args, steps: [], where: [args[0]], data: args };
    recordedDb.calls.push(call);
    const handler = recordedDb.handlers[model]?.[method] ?? recordedDb.base[model]?.[method];
    return Promise.resolve().then(() => (handler ? handler(call) : fallback(args)));
  };
}

Object.assign(atomic, {
  increment: atomicRecorder("increment", () => 1),
  incrementReturning: atomicRecorder("incrementReturning", () => []),
  upsertIncrement: atomicRecorder("upsertIncrement", () => "created"),
});

Object.assign(arrays, {
  has: (_fns: unknown, field: unknown, value: string) => ({ ...(field as object), op: "has", args: [value] }),
  hasSome: (_fns: unknown, field: unknown, values: readonly string[]) => ({ ...(field as object), op: "hasSome", args: [values] }),
  isEmpty: (_fns: unknown, field: unknown) => ({ ...(field as object), op: "isEmpty", args: [] }),
  isNotEmpty: (_fns: unknown, field: unknown) => ({ ...(field as object), op: "isNotEmpty", args: [] }),
});

function rollupRecorder(model: string) {
  return (_q: unknown, slice: unknown, usage: unknown) => {
    const call: DbCall = { model, method: "add", args: [slice, usage], steps: [], where: [slice], data: usage };
    recordedDb.calls.push(call);
    const handler = recordedDb.handlers[model]?.add ?? recordedDb.base[model]?.add;
    return Promise.resolve().then(() => (handler ? handler(call) : undefined));
  };
}

Object.assign(rollups, {
  addUsageDaily: rollupRecorder("UsageDaily"),
  addUsageLabelDaily: rollupRecorder("UsageLabelDaily"),
});

(globalThis as { db?: unknown }).db = client;
