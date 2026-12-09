import type { DbCall } from "./recorded-db";

export type TableRow = Record<string, unknown>;
export type Related = (relation: string, row: TableRow) => unknown;

type Node = Record<string, unknown>;

const ownRelation: Related = (relation, row) => row[relation];

function plain(value: unknown): unknown {
  return value instanceof Date ? value.getTime() : value;
}

function isNode(value: unknown): value is Node {
  return Boolean(value) && typeof value === "object" && !(value instanceof Date) && !Array.isArray(value);
}

function isColumn(value: unknown): value is { field: string } {
  return isNode(value) && "field" in value && !("op" in value);
}

function operand(row: TableRow, value: unknown): unknown {
  return isColumn(value) ? row[value.field] : value;
}

function likeMatches(actual: unknown, pattern: unknown, insensitive: boolean): boolean {
  if (typeof actual !== "string" || typeof pattern !== "string") return false;
  let source = "";
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index]!;
    if (character === "\\" && index + 1 < pattern.length) {
      source += pattern[index + 1]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      index += 1;
    } else if (character === "%") source += ".*";
    else if (character === "_") source += ".";
    else source += character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, insensitive ? "is" : "s").test(actual);
}

function compared(actual: unknown, expected: unknown, test: (a: number, b: number) => boolean): boolean {
  if (actual === null || actual === undefined || expected === null || expected === undefined) return false;
  return test(plain(actual) as number, plain(expected) as number);
}

function relatedRows(value: unknown): TableRow[] {
  if (Array.isArray(value)) return value as TableRow[];
  return value ? [value as TableRow] : [];
}

function fieldMatches(row: TableRow, node: Node, related: Related): boolean {
  const field = node.field as string;
  const args = (node.args as unknown[]) ?? [];
  const actual = row[field];
  const expected = operand(row, args[0]);
  switch (node.op) {
    case "eq":
      return expected === null ? actual === null || actual === undefined : plain(actual) === plain(expected);
    case "neq":
      return actual !== null && actual !== undefined && expected !== null && plain(actual) !== plain(expected);
    case "lt":
      return compared(actual, expected, (a, b) => a < b);
    case "lte":
      return compared(actual, expected, (a, b) => a <= b);
    case "gt":
      return compared(actual, expected, (a, b) => a > b);
    case "gte":
      return compared(actual, expected, (a, b) => a >= b);
    case "in":
      return (expected as unknown[]).map(plain).includes(plain(actual));
    case "notIn":
      return actual !== null && actual !== undefined && !(expected as unknown[]).map(plain).includes(plain(actual));
    case "isNull":
      return actual === null || actual === undefined;
    case "isNotNull":
      return actual !== null && actual !== undefined;
    case "like":
      return likeMatches(actual, expected, false);
    case "ilike":
      return likeMatches(actual, expected, true);
    case "has":
      return Array.isArray(actual) && actual.includes(expected);
    case "hasSome":
      return Array.isArray(actual) && (expected as unknown[]).some((item) => actual.includes(item));
    case "isEmpty":
      return Array.isArray(actual) && actual.length === 0;
    case "isNotEmpty":
      return Array.isArray(actual) && actual.length > 0;
    case "some":
      return relatedRows(related(field, row)).some((item) => args[0] === undefined || matchesCondition(item, args[0], related));
    case "none":
      return !relatedRows(related(field, row)).some((item) => args[0] === undefined || matchesCondition(item, args[0], related));
    case "every":
      return relatedRows(related(field, row)).every((item) => matchesCondition(item, args[0], related));
    default:
      throw new Error(`The test database cannot evaluate ${String(node.op)}`);
  }
}

export function matchesCondition(row: TableRow, condition: unknown, related: Related = ownRelation): boolean {
  if (condition === undefined) return true;
  if (!isNode(condition)) return Boolean(condition);
  if ("fn" in condition) {
    const args = (condition.args as unknown[]) ?? [];
    if (condition.fn === "and") return args.every((arg) => matchesCondition(row, arg, related));
    if (condition.fn === "or") return args.some((arg) => matchesCondition(row, arg, related));
    throw new Error(`The test database cannot evaluate ${String(condition.fn)}`);
  }
  if ("raw" in condition) throw new Error("The test database cannot evaluate raw SQL");
  if ("field" in condition && "op" in condition) return fieldMatches(row, condition, related);
  return Object.entries(condition).every(([key, expected]) => {
    if (expected === undefined) return true;
    const actual = row[key];
    if (expected === null) return actual === null || actual === undefined;
    return plain(actual) === plain(expected);
  });
}

export function matchesWhere(row: TableRow, where: readonly unknown[], related: Related = ownRelation): boolean {
  return where.every((condition) => matchesCondition(row, condition, related));
}

export function selectedFields(call: DbCall): string[] | null {
  const select = call.steps.find((step) => step.method === "select");
  return select ? (select.args as string[]) : null;
}

export function picked(row: TableRow, call: DbCall): TableRow {
  const fields = selectedFields(call);
  return fields ? Object.fromEntries(fields.map((field) => [field, row[field]])) : { ...row };
}

export function limitOf(call: DbCall): number | null {
  const limit = call.steps.find((step) => step.method === "limit");
  return limit ? (limit.args[0] as number) : null;
}

export function applyIncrement(row: TableRow, add: Record<string, unknown>, set: Record<string, unknown> = {}): void {
  for (const [key, value] of Object.entries(add)) {
    if (value === undefined) continue;
    row[key] = Number(row[key] ?? 0) + Number(value);
  }
  for (const [key, value] of Object.entries(set)) {
    if (value !== undefined) row[key] = value;
  }
}
