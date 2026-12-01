type Row = Record<string, unknown>;
type Node = Record<string, unknown>;

function own(node: Node, key: string): unknown {
  return key in node ? node[key] : undefined;
}

function comparable(value: unknown): unknown {
  return value instanceof Date ? value.getTime() : value;
}

function likePattern(pattern: string, flags: string): RegExp {
  const source = pattern.replace(/\\(.)|([%_])|([.*+?^${}()|[\]\\])/g, (_match, escaped: string, wildcard: string, special: string) => {
    if (escaped !== undefined) return escaped.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (wildcard !== undefined) return wildcard === "%" ? ".*" : ".";
    return `\\${special}`;
  });
  return new RegExp(`^${source}$`, flags);
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function fieldMatches(value: unknown, op: string, args: unknown[]): boolean {
  const [first] = args;
  switch (op) {
    case "eq":
      return first === null ? value === null || value === undefined : comparable(value) === comparable(first);
    case "neq":
      return comparable(value) !== comparable(first);
    case "gt":
      return value !== null && value !== undefined && (comparable(value) as number) > (comparable(first) as number);
    case "gte":
      return value !== null && value !== undefined && (comparable(value) as number) >= (comparable(first) as number);
    case "lt":
      return value !== null && value !== undefined && (comparable(value) as number) < (comparable(first) as number);
    case "lte":
      return value !== null && value !== undefined && (comparable(value) as number) <= (comparable(first) as number);
    case "in":
      return list(first).some((item) => comparable(item) === comparable(value));
    case "notIn":
      return !list(first).some((item) => comparable(item) === comparable(value));
    case "isNull":
      return value === null || value === undefined;
    case "isNotNull":
      return value !== null && value !== undefined;
    case "like":
      return typeof value === "string" && likePattern(String(first), "s").test(value);
    case "ilike":
      return typeof value === "string" && likePattern(String(first), "is").test(value);
    case "has":
      return list(value).includes(first);
    case "hasSome":
      return list(first).some((item) => list(value).includes(item));
    case "isEmpty":
      return list(value).length === 0;
    case "isNotEmpty":
      return list(value).length > 0;
    default:
      return true;
  }
}

export function clauseMatches(row: Row, clause: unknown): boolean {
  if (!clause || typeof clause !== "object") return true;
  const node = clause as Node;
  const fn = own(node, "fn");
  if (fn === "and") return list(own(node, "args")).every((arg) => clauseMatches(row, arg));
  if (fn === "or") return list(own(node, "args")).some((arg) => clauseMatches(row, arg));
  const op = own(node, "op");
  if (op === "not" && "on" in node) return !clauseMatches(row, own(node, "on"));
  const field = own(node, "field");
  if (typeof field === "string" && typeof op === "string") return fieldMatches(row[field], op, list(own(node, "args")));
  return Object.entries(node).every(([key, value]) => value === undefined || fieldMatches(row[key], "eq", [value]));
}

export function rowMatches(row: Row, clauses: readonly unknown[]): boolean {
  return clauses.every((clause) => clauseMatches(row, clause));
}

export function whereValue(clauses: readonly unknown[], field: string): unknown {
  for (const clause of clauses) {
    if (!clause || typeof clause !== "object") continue;
    const node = clause as Node;
    if ("field" in node) {
      if (node.field === field && node.op === "eq") return list(node.args)[0];
      continue;
    }
    if ("fn" in node) {
      const found = whereValue(list(node.args), field);
      if (found !== undefined) return found;
      continue;
    }
    if (field in node && node[field] !== undefined) return node[field];
  }
  return undefined;
}

export async function recordedFilter(model: string, filter: unknown): Promise<unknown[]> {
  const { default: db } = await import("@/lib/db/prisma");
  const { recordedDb } = await import("./recorded-db");
  const collection = (db.orm.public as unknown as Record<string, { where(input: unknown): { all(): PromiseLike<unknown> } }>)[model];
  await collection.where(filter).all();
  return recordedDb.calls.at(-1)?.where ?? [];
}
