import type { JsonMap } from "@/types/gateway";
import type { HostedBodyEncoding, HostedQueryStyle, HostedResponseKind, HostedTool, McpToolAction } from "@/types/mcp";
import type { McpJevCategory } from "@/types/mcp-build";

export type EvalParamLocation = "path" | "query" | "header" | "cookie" | "body";

export type EvalParam = {
  name: string;
  in: EvalParamLocation;
  required?: boolean;
  type?: string;
  style?: HostedQueryStyle;
  explode?: boolean;
};

export type EvalBody = { encoding: HostedBodyEncoding; root?: boolean; files?: string[] };

export type EvalOperation = {
  method: string;
  path: string;
  name?: string;
  action?: McpToolAction;
  params?: EvalParam[];
  body?: EvalBody;
  headers?: Record<string, string>;
  response?: { kind?: HostedResponseKind; items?: string };
  exhaustive?: boolean;
};

export type EvalExpected = {
  baseUrl?: string;
  auth?: { type: string; header?: string };
  headers?: Record<string, string>;
  operations: EvalOperation[];
};

export type EvalProducedServer = { baseUrl: string; authType: string; authHeader?: string; headers?: Record<string, string> };

export type EvalProduced = { server: EvalProducedServer | null; tools: HostedTool[] };

export type EvalFinding = { category: McpJevCategory; operation: string; field: string; problem: string };

export type EvalOperationScore = {
  operation: string;
  tool: string | null;
  checks: number;
  passed: number;
  score: number;
  findings: EvalFinding[];
};

export type EvalRatio = { checked: number; correct: number; rate: number };

export type EvalScore = {
  operations: { expected: number; produced: number; matched: number; recall: number; precision: number; f1: number };
  params: {
    expected: number;
    found: number;
    invented: number;
    recall: number;
    precision: number;
    location: EvalRatio;
    required: EvalRatio;
    type: EvalRatio;
  };
  queryStyle: EvalRatio;
  body: EvalRatio;
  action: EvalRatio;
  headers: EvalRatio;
  response: EvalRatio;
  baseUrl: boolean | null;
  auth: boolean | null;
  detail: number;
  score: number;
  categories: Partial<Record<McpJevCategory, number>>;
  perOperation: EvalOperationScore[];
  findings: EvalFinding[];
};

type WireParam = { arg: string; name: string; in: EvalParamLocation; required: boolean; type: string; style: string; explode: boolean };

type Counter = { checked: number; correct: number };

const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);

function asMap(value: unknown): JsonMap | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

function ratio(counter: Counter): EvalRatio {
  return { ...counter, rate: counter.checked ? counter.correct / counter.checked : 1 };
}

function share(part: number, whole: number, empty = 1): number {
  return whole ? part / whole : empty;
}

export function basePathOf(baseUrl: string): string {
  if (!baseUrl) return "";
  if (baseUrl.startsWith("/")) return baseUrl.replace(/\/+$/, "");
  if (!URL.canParse(baseUrl)) return "";
  return new URL(baseUrl).pathname.replace(/\/+$/, "");
}

function originOf(baseUrl: string): string {
  return URL.canParse(baseUrl) ? new URL(baseUrl).origin.toLowerCase() : "";
}

export function pathSkeleton(path: string): string {
  const bare = path.split("#")[0]!.trim();
  const skeleton = bare
    .replace(/'\{[^{}]*\}'/g, "{}")
    .replace(/\{[^{}]*\}/g, "{}")
    .replace(/\/{2,}/g, "/")
    .toLowerCase();
  return skeleton.length > 1 ? skeleton.replace(/\/+$/, "") : skeleton;
}

export function fullPath(baseUrl: string, path: string): string {
  const base = pathSkeleton(basePathOf(baseUrl) || "/");
  const own = pathSkeleton(path.startsWith("/") ? path : `/${path}`);
  if (base === "/" || own === base || own.startsWith(`${base}/`)) return own;
  return `${base}${own}`;
}

function keyOf(method: string, baseUrl: string, path: string): string {
  return `${method.toUpperCase()} ${fullPath(baseUrl, path)}`;
}

function typeOf(schema: unknown): string {
  const map = asMap(schema);
  if (!map) return "";
  if (typeof map.type === "string") return map.type;
  if (Array.isArray(map.type)) return String(map.type.find((entry) => entry !== "null") ?? "");
  return asMap(map.properties) ? "object" : "";
}

function deepObjectMembers(name: string, produced: WireParam[], used: ReadonlySet<WireParam>): WireParam[] {
  const prefix = `${name.toLowerCase()}[`;
  return produced.filter(
    (param) => !used.has(param) && param.in === "query" && param.name.toLowerCase().startsWith(prefix) && param.name.endsWith("]"),
  );
}

export function wireParams(tool: HostedTool): WireParam[] {
  const properties = asMap(tool.inputSchema.properties) ?? {};
  const required = new Set(Array.isArray(tool.inputSchema.required) ? tool.inputSchema.required.map(String) : []);
  const mapped = new Map((tool.params ?? []).map((param) => [param.arg, param]));
  const pathArgs = [...tool.path.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]!);
  const legacyQuery = new Set(tool.query);
  const bodyFields = tool.body?.fields ?? {};
  const out: WireParam[] = [];
  const seen = new Set<string>();
  const push = (arg: string, name: string, place: EvalParamLocation, style = "", explode = true) => {
    if (seen.has(arg)) return;
    seen.add(arg);
    out.push({ arg, name, in: place, required: required.has(arg) || place === "path", type: typeOf(properties[arg]), style, explode });
  };
  for (const arg of pathArgs) {
    const param = mapped.get(arg);
    push(arg, param?.name ?? arg, "path");
  }
  for (const [arg, param] of mapped) {
    if (param.in === "path") continue;
    push(arg, param.name, param.in, param.in === "query" ? (param.style ?? "form") : "", param.explode ?? true);
  }
  for (const arg of Object.keys(properties)) {
    if (seen.has(arg)) continue;
    if (legacyQuery.has(arg)) {
      push(arg, arg, "query", "form");
      continue;
    }
    const inBody = BODY_METHODS.has(tool.method) || (tool.body !== undefined && tool.method !== "GET");
    push(arg, bodyFields[arg] ?? arg, inBody ? "body" : "query", inBody ? "" : "form");
  }
  return out;
}

function sameName(location: EvalParamLocation, left: string, right: string): boolean {
  if (location === "header" || location === "cookie") return left.toLowerCase() === right.toLowerCase();
  return left === right;
}

function looseName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function findParam(expected: EvalParam, produced: WireParam[], expectedPathIndex: number, used: Set<WireParam>): WireParam | null {
  if (expected.in === "path") {
    const paths = produced.filter((param) => param.in === "path");
    const byIndex = paths[expectedPathIndex];
    if (byIndex && !used.has(byIndex)) return byIndex;
  }
  const exact = produced.find((param) => !used.has(param) && param.in === expected.in && sameName(expected.in, param.name, expected.name));
  if (exact) return exact;
  const anywhere = produced.find((param) => !used.has(param) && sameName(expected.in, param.name, expected.name));
  if (anywhere) return anywhere;
  return produced.find((param) => !used.has(param) && looseName(param.name) === looseName(expected.name)) ?? null;
}

function typeMatches(expected: string, produced: string): boolean {
  if (!expected) return true;
  if (expected === produced) return true;
  return expected === "number" && produced === "integer";
}

type Tally = {
  params: { expected: number; found: number; invented: number; producedCompared: number };
  location: Counter;
  required: Counter;
  type: Counter;
  queryStyle: Counter;
  body: Counter;
  action: Counter;
  headers: Counter;
  response: Counter;
};

function emptyTally(): Tally {
  const counter = () => ({ checked: 0, correct: 0 });
  return {
    params: { expected: 0, found: 0, invented: 0, producedCompared: 0 },
    location: counter(),
    required: counter(),
    type: counter(),
    queryStyle: counter(),
    body: counter(),
    action: counter(),
    headers: counter(),
    response: counter(),
  };
}

function scoreOperation(
  label: string,
  expected: EvalOperation,
  tool: HostedTool,
  server: EvalProducedServer | null,
  tally: Tally,
): EvalOperationScore {
  const findings: EvalFinding[] = [];
  let checks = 1;
  let passed = 1;
  const check = (counter: Counter | null, ok: boolean, category: McpJevCategory, field: string, problem: string) => {
    checks += 1;
    if (counter) counter.checked += 1;
    if (ok) {
      passed += 1;
      if (counter) counter.correct += 1;
      return;
    }
    findings.push({ category, operation: label, field, problem });
  };
  if (expected.action)
    check(tally.action, tool.action === expected.action, "action_wrong", "action", `expected ${expected.action}, got ${tool.action}`);
  const produced = wireParams(tool);
  const used = new Set<WireParam>();
  let pathIndex = 0;
  for (const param of expected.params ?? []) {
    tally.params.expected += 1;
    const index = param.in === "path" ? pathIndex++ : -1;
    const found = findParam(param, produced, index, used);
    const field = `${param.in}.${param.name}`;
    const members = !found && param.in === "query" && param.style === "deepObject" ? deepObjectMembers(param.name, produced, used) : [];
    if (members.length) {
      for (const member of members) used.add(member);
      tally.params.found += 1;
      check(null, true, "param_missing", field, "");
      check(tally.location, true, "param_location", field, "");
      check(tally.queryStyle, true, "query_style", field, "");
      continue;
    }
    check(null, Boolean(found), "param_missing", field, `parameter ${param.name} (${param.in}) is missing`);
    if (!found) continue;
    used.add(found);
    tally.params.found += 1;
    check(tally.location, found.in === param.in, "param_location", field, `expected in ${param.in}, got ${found.in}`);
    if (param.required !== undefined && param.in !== "path") {
      check(
        tally.required,
        found.required === param.required,
        "param_required",
        field,
        `expected required ${param.required}, got ${found.required}`,
      );
    }
    if (param.type)
      check(tally.type, typeMatches(param.type, found.type), "param_type", field, `expected type ${param.type}, got ${found.type || "none"}`);
    if (param.style && found.in === "query") {
      const ok = found.style === param.style && (param.explode === undefined || found.explode === param.explode);
      check(
        tally.queryStyle,
        ok,
        "query_style",
        field,
        `expected ${param.style}${param.explode === undefined ? "" : ` explode=${param.explode}`}, got ${found.style || "none"} explode=${found.explode}`,
      );
    }
  }
  if (expected.exhaustive !== false && expected.params) {
    for (const param of produced) {
      tally.params.producedCompared += 1;
      if (used.has(param)) continue;
      tally.params.invented += 1;
      checks += 1;
      findings.push({
        category: "param_invented",
        operation: label,
        field: `${param.in}.${param.name}`,
        problem: `parameter ${param.name} (${param.in}) is not documented`,
      });
    }
  }
  if (expected.body) {
    const encoding = tool.body?.encoding ?? "json";
    check(
      tally.body,
      encoding === expected.body.encoding,
      "body_encoding",
      "body.encoding",
      `expected ${expected.body.encoding}, got ${encoding}`,
    );
    if (expected.body.root !== undefined) {
      check(
        tally.body,
        Boolean(tool.body?.root) === expected.body.root,
        "body_shape",
        "body.root",
        expected.body.root ? "the body should be one root argument" : "the body should not be a root argument",
      );
    }
    for (const file of expected.body.files ?? []) {
      const files = (tool.body?.files ?? []).map((arg) => tool.body?.fields?.[arg] ?? arg);
      check(tally.body, files.includes(file), "body_shape", `body.files.${file}`, `${file} should be sent as a file part`);
    }
  }
  for (const [name, value] of Object.entries(expected.headers ?? {})) {
    const merged = { ...(server?.headers ?? {}), ...(tool.headers ?? {}) };
    const key = Object.keys(merged).find((header) => header.toLowerCase() === name.toLowerCase());
    check(tally.headers, Boolean(key) && merged[key!] === value, "header_missing", `headers.${name}`, `header ${name}: ${value} is not sent`);
  }
  if (expected.response?.kind) {
    const kind = tool.response?.kind ?? "json";
    check(tally.response, kind === expected.response.kind, "response_wrong", "response.kind", `expected ${expected.response.kind}, got ${kind}`);
  }
  if (expected.response?.items) {
    check(
      tally.response,
      tool.response?.items === expected.response.items,
      "response_wrong",
      "response.items",
      `expected items at ${expected.response.items}, got ${tool.response?.items ?? "none"}`,
    );
  }
  return { operation: label, tool: tool.name, checks, passed, score: share(passed, checks), findings };
}

function similarPath(left: string, right: string): boolean {
  const a = left.split("/").filter(Boolean);
  const b = right.split("/").filter(Boolean);
  if (!a.length || !b.length || Math.abs(a.length - b.length) > 1) return false;
  const shared = a.filter((segment, index) => b[index] === segment && segment !== "{}").length;
  const literal = Math.max(a.filter((segment) => segment !== "{}").length, b.filter((segment) => segment !== "{}").length);
  return literal > 0 && shared >= Math.max(1, literal - 1);
}

export function scoreBuild(produced: EvalProduced, expected: EvalExpected): EvalScore {
  const producedBase = produced.server?.baseUrl ?? "";
  const expectedBase = expected.baseUrl ?? producedBase;
  const tools = produced.tools.map((tool) => ({ tool, key: keyOf(tool.method, producedBase, tool.path) }));
  const free = new Set(tools.map((_, index) => index));
  const findings: EvalFinding[] = [];
  const perOperation: EvalOperationScore[] = [];
  const tally = emptyTally();
  const pairs: { expected: EvalOperation; label: string; index: number | null }[] = expected.operations.map((operation) => ({
    expected: operation,
    label: `${operation.method.toUpperCase()} ${operation.path}${operation.name ? ` (${operation.name})` : ""}`,
    index: null,
  }));
  for (const pair of pairs) {
    if (!pair.expected.name) continue;
    const key = keyOf(pair.expected.method, expectedBase, pair.expected.path);
    const index = [...free].find((slot) => tools[slot]!.tool.name === pair.expected.name && tools[slot]!.key === key);
    if (index !== undefined) {
      pair.index = index;
      free.delete(index);
    }
  }
  for (const pair of pairs) {
    if (pair.index !== null) continue;
    const key = keyOf(pair.expected.method, expectedBase, pair.expected.path);
    const candidates = [...free].filter((slot) => tools[slot]!.key === key);
    const index = candidates.find((slot) => tools[slot]!.tool.name === pair.expected.name) ?? candidates[0];
    if (index !== undefined) {
      pair.index = index;
      free.delete(index);
    }
  }
  let matched = 0;
  let detailSum = 0;
  for (const pair of pairs) {
    if (pair.index === null) continue;
    matched += 1;
    const result = scoreOperation(pair.label, pair.expected, tools[pair.index]!.tool, produced.server, tally);
    detailSum += result.score;
    perOperation.push(result);
    findings.push(...result.findings);
  }
  for (const pair of pairs) {
    if (pair.index !== null) continue;
    const path = fullPath(expectedBase, pair.expected.path);
    const method = pair.expected.method.toUpperCase();
    const named = pair.expected.name ? [...free].find((slot) => tools[slot]!.tool.name === pair.expected.name) : undefined;
    const wrongMethod = [...free].find((slot) => fullPath(producedBase, tools[slot]!.tool.path) === path);
    const wrongPath = [...free].find(
      (slot) => tools[slot]!.tool.method === method && similarPath(fullPath(producedBase, tools[slot]!.tool.path), path),
    );
    let finding: EvalFinding;
    let tool: string | null = null;
    if (named !== undefined) {
      free.delete(named);
      tool = tools[named]!.tool.name;
      finding = { category: "path_wrong", operation: pair.label, field: "path", problem: `tool ${tool} calls ${tools[named]!.key}` };
    } else if (wrongMethod !== undefined) {
      free.delete(wrongMethod);
      tool = tools[wrongMethod]!.tool.name;
      finding = {
        category: "method_wrong",
        operation: pair.label,
        field: "method",
        problem: `tool ${tool} uses ${tools[wrongMethod]!.tool.method}`,
      };
    } else if (wrongPath !== undefined) {
      free.delete(wrongPath);
      tool = tools[wrongPath]!.tool.name;
      finding = { category: "path_wrong", operation: pair.label, field: "path", problem: `tool ${tool} calls ${tools[wrongPath]!.key}` };
    } else {
      finding = { category: "operation_wrong", operation: pair.label, field: "operation", problem: "no tool covers this operation" };
    }
    findings.push(finding);
    perOperation.push({ operation: pair.label, tool, checks: 1, passed: 0, score: 0, findings: [finding] });
  }
  for (const slot of free) {
    const { tool, key } = tools[slot]!;
    findings.push({
      category: "operation_invented",
      operation: key,
      field: "operation",
      problem: `tool ${tool.name} is not an expected operation`,
    });
  }
  let baseUrl: boolean | null = null;
  if (expected.baseUrl !== undefined) {
    baseUrl = Boolean(producedBase) && originOf(producedBase) === originOf(expected.baseUrl);
    if (!baseUrl)
      findings.push({
        category: "base_url_wrong",
        operation: "server",
        field: "baseUrl",
        problem: `expected ${expected.baseUrl}, got ${producedBase || "none"}`,
      });
  }
  let auth: boolean | null = null;
  if (expected.auth) {
    const type = produced.server?.authType ?? "none";
    const header = (produced.server?.authHeader ?? "").toLowerCase();
    auth = type === expected.auth.type && (!expected.auth.header || header === expected.auth.header.toLowerCase());
    if (!auth)
      findings.push({
        category: "auth_wrong",
        operation: "server",
        field: "auth",
        problem: `expected ${expected.auth.type}${expected.auth.header ? ` ${expected.auth.header}` : ""}, got ${type}${header ? ` ${header}` : ""}`,
      });
  }
  for (const [name, value] of Object.entries(expected.headers ?? {})) {
    tally.headers.checked += 1;
    const headers = produced.server?.headers ?? {};
    const key = Object.keys(headers).find((header) => header.toLowerCase() === name.toLowerCase());
    if (key && headers[key] === value) tally.headers.correct += 1;
    else
      findings.push({
        category: "header_missing",
        operation: "server",
        field: `headers.${name}`,
        problem: `header ${name}: ${value} is not sent`,
      });
  }
  const expectedCount = expected.operations.length;
  const recall = share(matched, expectedCount);
  const precision = share(matched, tools.length, expectedCount ? 0 : 1);
  const f1 = recall + precision ? (2 * recall * precision) / (recall + precision) : 0;
  const detail = matched ? detailSum / matched : 0;
  const covered = expectedCount ? detailSum / expectedCount : tools.length ? 0 : 1;
  const serverChecks = [baseUrl, auth].filter((value): value is boolean => value !== null);
  const serverScore = serverChecks.length ? serverChecks.filter(Boolean).length / serverChecks.length : 1;
  const categories: Partial<Record<McpJevCategory, number>> = {};
  for (const finding of findings) categories[finding.category] = (categories[finding.category] ?? 0) + 1;
  const paramPrecisionBase = tally.params.found + tally.params.invented;
  return {
    operations: { expected: expectedCount, produced: tools.length, matched, recall, precision, f1 },
    params: {
      expected: tally.params.expected,
      found: tally.params.found,
      invented: tally.params.invented,
      recall: share(tally.params.found, tally.params.expected),
      precision: share(tally.params.found, paramPrecisionBase),
      location: ratio(tally.location),
      required: ratio(tally.required),
      type: ratio(tally.type),
    },
    queryStyle: ratio(tally.queryStyle),
    body: ratio(tally.body),
    action: ratio(tally.action),
    headers: ratio(tally.headers),
    response: ratio(tally.response),
    baseUrl,
    auth,
    detail,
    score: round(0.4 * f1 + 0.5 * covered + 0.1 * serverScore),
    categories,
    perOperation,
    findings,
  };
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function scoreLine(name: string, score: EvalScore): string {
  const percent = (value: number) => `${Math.round(value * 100)}%`.padStart(5);
  return [
    name.padEnd(18),
    percent(score.score),
    `ops ${score.operations.matched}/${score.operations.expected}`.padEnd(11),
    `P ${percent(score.operations.precision)}`,
    `params ${percent(score.params.recall)}`,
    `loc ${percent(score.params.location.rate)}`,
    `req ${percent(score.params.required.rate)}`,
    `style ${percent(score.queryStyle.rate)}`,
    `body ${percent(score.body.rate)}`,
    `action ${percent(score.action.rate)}`,
    `base ${score.baseUrl === null ? "  -" : score.baseUrl ? "yes" : " no"}`,
    `auth ${score.auth === null ? "  -" : score.auth ? "yes" : " no"}`,
  ].join("  ");
}
