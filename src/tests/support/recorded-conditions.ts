export type RecordedCondition = { field: string; op: string; value: unknown };

type RecordedNode = { field?: unknown; op?: unknown; fn?: unknown; args?: unknown };

function argsOf(node: RecordedNode): unknown[] {
  return Array.isArray(node.args) ? node.args : [];
}

export function conditionsOf(where: readonly unknown[]): RecordedCondition[] {
  const out: RecordedCondition[] = [];
  const visit = (value: unknown): void => {
    if (value === undefined || value === null || typeof value !== "object") return;
    const node = value as RecordedNode;
    if (node.fn === "and") {
      for (const arg of argsOf(node)) visit(arg);
      return;
    }
    if (typeof node.field === "string" && typeof node.op === "string") {
      out.push({ field: node.field, op: node.op, value: argsOf(node)[0] });
      return;
    }
    if (typeof node.fn === "string") {
      out.push({ field: "", op: node.fn, value: argsOf(node) });
      return;
    }
    if (node.fn === undefined) {
      for (const [field, member] of Object.entries(value)) {
        if (member !== undefined) out.push({ field, op: member === null ? "isNull" : "eq", value: member });
      }
    }
  };
  for (const entry of where) visit(entry);
  return out;
}

export function equalities(where: readonly unknown[]): [string, unknown][] {
  return conditionsOf(where)
    .filter((condition) => condition.op === "eq")
    .map((condition) => [condition.field, condition.value]);
}

export function conditionOn(where: readonly unknown[], field: string, op: string): RecordedCondition | undefined {
  return conditionsOf(where).find((condition) => condition.field === field && condition.op === op);
}

function same(left: unknown, right: unknown): boolean {
  if (left instanceof Date || right instanceof Date) {
    return left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
  }
  return (left ?? null) === (right ?? null);
}

function compared(left: unknown, right: unknown): number | null {
  if (left === null || left === undefined || right === null || right === undefined) return null;
  const a = left instanceof Date ? left.getTime() : left;
  const b = right instanceof Date ? right.getTime() : right;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  return null;
}

function holds(row: Record<string, unknown>, field: string, op: string, value: unknown): boolean {
  const current = row[field];
  const order = compared(current, value);
  switch (op) {
    case "eq":
      return same(current, value);
    case "neq":
      return current !== null && current !== undefined && !same(current, value);
    case "isNull":
      return current === null || current === undefined;
    case "isNotNull":
      return current !== null && current !== undefined;
    case "in":
      return Array.isArray(value) && value.some((member) => same(current, member));
    case "notIn":
      return Array.isArray(value) && !value.some((member) => same(current, member));
    case "lt":
      return order !== null && order < 0;
    case "lte":
      return order !== null && order <= 0;
    case "gt":
      return order !== null && order > 0;
    case "gte":
      return order !== null && order >= 0;
    case "has":
      return Array.isArray(current) && current.includes(value);
    case "isEmpty":
      return Array.isArray(current) && current.length === 0;
    case "isNotEmpty":
      return Array.isArray(current) && current.length > 0;
    default:
      throw new Error(`Unsupported recorded operator ${op}`);
  }
}

function matchesNode(row: Record<string, unknown>, value: unknown): boolean {
  if (value === undefined || value === null || typeof value !== "object") return true;
  const node = value as RecordedNode;
  if (node.fn === "and") return argsOf(node).every((arg) => matchesNode(row, arg));
  if (node.fn === "or") return argsOf(node).some((arg) => matchesNode(row, arg));
  if (typeof node.field === "string" && typeof node.op === "string") return holds(row, node.field, node.op, argsOf(node)[0]);
  if (node.fn !== undefined) throw new Error(`Unsupported recorded function ${String(node.fn)}`);
  return Object.entries(value).every(([field, member]) => member === undefined || holds(row, field, member === null ? "isNull" : "eq", member));
}

export function matchesWhere(row: Record<string, unknown>, where: readonly unknown[]): boolean {
  return where.every((entry) => matchesNode(row, entry));
}
