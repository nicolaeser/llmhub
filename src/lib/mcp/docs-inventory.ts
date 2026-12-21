import { basePathOf, normalizeBaseUrl } from "@/lib/mcp/base-url";
import { cleanParamName, cleanToolName } from "@/lib/mcp/hosted";
import { MCP_HTTP_METHODS } from "@/schemas/mcp";
import type { JsonMap } from "@/types/gateway";
import type { HostedTool } from "@/types/mcp";
import type {
  McpDiscoveredOperation,
  McpEmptyPage,
  McpEndpointHint,
  McpHttpMethod,
  McpInventory,
  McpOperation,
  McpOperationSource,
} from "@/types/mcp-build";

export const OPERATION_CONTEXT_CHARS = 12_000;
export const MAX_EMPTY_PAGES = 2_000;
export const MAX_EMPTY_SECTIONS = 30;

const CONTEXT_BEFORE = 600;
const MAX_PATH = 300;
const MAX_TITLE = 160;
const MAX_CURL = 4_000;
const API_SIGNAL_MIN = 3;
const SPEC_METHODS = ["get", "post", "put", "patch", "delete"] as const;
const METHOD_PATH =
  /(?<![A-Za-z0-9_-])(GET|POST|PUT|PATCH|DELETE)(?:\s*[:|]\s*|\s+)(?:[`*"']\s*)?((?:https?:\/\/[^\s/"'`]+)?\/[^\s"'`]*|(?:\{\{[^}\s]+\}\}|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?)\/[^\s"'`]*)/g;
const METHOD_LINE = new RegExp(METHOD_PATH.source);
const CURL = /(?<![A-Za-z0-9_-])curl\s/g;
const CURL_METHOD = /(?:^|\s)(?:-X\s*|--request[\s=]+)["']?([A-Za-z]+)/;
const CURL_DATA = /(?:^|\s)(?:-d|--data(?:-raw|-binary|-urlencode)?|-F|--form|--json|-T|--upload-file)(?=[\s=]|$)/;
const CURL_URL = /(?:^|\s)["']?((?:https?:\/\/[^\s/"']+|\{\{[^}\s]+\}\}|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|<[A-Za-z_][\w-]*>)(\/[^\s"']*)?)["']?/g;
const HEADING = /^#{1,6}\s+(.+)$/;
const HEADING_ANCHOR = /\s*\{#([^}\s]+)\}\s*$/;
const FILE_SEGMENT = /\.(?:html?|png|jpe?g|gif|svg|webp|ico|css|js|mjs|map|md|txt|pdf|woff2?|ttf|zip)$/i;
const ANGLE_PARAM = /<([A-Za-z_][A-Za-z0-9_-]*)>/g;
const COLON_PARAM = /(^|\/):([A-Za-z_][A-Za-z0-9_]*)/g;
const BRACE_PARAM = /\{([^{}/]*)\}/g;
const API_WORDS =
  /\b(?:endpoints?|requests?|responses?|parameters?|query|body|returns?|status code|http|json|headers?|payload|required|optional|anfrage|antwort)\b/gi;
const STATUS_CODE = /\b(?:200|201|202|204|400|401|403|404|409|422|429|500)\b/g;
const API_BASE = /\/(?:api\d*|rest|json|v\d+(?:\.\d+)?)$/i;
const PATH_TOKEN = /(?:^|\s)\/[A-Za-z0-9_{}:.-]+\/[A-Za-z0-9_{}:./-]+/g;

type Found = {
  method: McpHttpMethod;
  path: string;
  absolute: boolean;
  title: string;
  source: McpOperationSource;
  order: number;
};

export type InventoryPage = { url: string; title: string; text: string; kind: string };

export type InventorySpec = { url: string; document: JsonMap };

function methodOf(raw: string): McpHttpMethod | null {
  const upper = raw.toUpperCase();
  return MCP_HTTP_METHODS.find((method) => method === upper) ?? null;
}

function decodedPath(value: string): string {
  return value.replace(/%7B/gi, "{").replace(/%7D/gi, "}").replace(/%3A/gi, ":");
}

function balanced(value: string): string {
  let out = value;
  for (;;) {
    const opens = (out.match(/\{/g) ?? []).length;
    const closes = (out.match(/\}/g) ?? []).length;
    if (closes > opens && out.endsWith("}")) out = out.slice(0, -1);
    else if (opens > closes && out.endsWith("{")) out = out.slice(0, -1);
    else return out;
  }
}

export function normalizePath(raw: string): string | null {
  let value = decodedPath(raw.trim());
  const cut = value.search(/[?#]/);
  if (cut >= 0) value = value.slice(0, cut);
  value = balanced(value.replace(/[.,;:!)\]"'`*>]+$/, ""));
  value = value.replace(/[.,;:!)\]"'`*]+$/, "");
  if (!value.startsWith("/") || value.length > MAX_PATH || value.includes("..") || /\s/.test(value)) return null;
  value = value
    .replace(ANGLE_PARAM, (_match, name: string) => `{${name}}`)
    .replace(COLON_PARAM, (_match, lead: string, name: string) => `${lead}{${name}}`)
    .replace(BRACE_PARAM, (_match, inner: string) => `{${cleanParamName(inner) || "id"}}`)
    .replace(/\/{2,}/g, "/");
  if (value.length > 1) value = value.replace(/\/+$/, "");
  if (value === "/" || !/[A-Za-z]/.test(value.replace(BRACE_PARAM, ""))) return null;
  if (/[<>{}]/.test(value.replace(BRACE_PARAM, ""))) return null;
  const segments = value.split("/").filter(Boolean);
  if (segments.some((segment) => FILE_SEGMENT.test(segment))) return null;
  return value;
}

export function pathSkeleton(path: string): string {
  return path.replace(BRACE_PARAM, "{}").toLowerCase();
}

export function operationKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${pathSkeleton(path)}`;
}

function stripPrefix(path: string, prefix: string): string {
  if (!prefix || prefix === "/") return path;
  if (pathSkeleton(path) === pathSkeleton(prefix)) return path;
  return pathSkeleton(path).startsWith(`${pathSkeleton(prefix)}/`) ? path.slice(prefix.length) : path;
}

function lineAround(text: string, offset: number): { start: number; end: number } {
  const start = text.lastIndexOf("\n", offset - 1) + 1;
  const newline = text.indexOf("\n", offset);
  return { start, end: newline < 0 ? text.length : newline };
}

function cleanLine(line: string): string {
  return line
    .replace(HEADING, "$1")
    .replace(HEADING_ANCHOR, "")
    .replace(/[#*`|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function titleNear(text: string, offset: number, matched: string, curl: boolean): string {
  const { start, end } = lineAround(text, offset);
  const own = cleanLine(text.slice(start, offset) + " " + text.slice(offset + matched.length, end))
    .replace(/^[:\-–—]+|[:\-–—]+$/g, "")
    .trim();
  const sentence = !curl && own.split(" ").length >= 3 && !/[\\$]|(?:^|\s)-{1,2}[A-Za-z]/.test(own);
  if (sentence) return own.slice(0, MAX_TITLE);
  let cursor = start - 1;
  let plain = "";
  for (let scanned = 0; cursor > 0 && scanned < CONTEXT_BEFORE * 3;) {
    const previous = lineAround(text, cursor);
    const raw = text.slice(previous.start, previous.end);
    scanned += raw.length + 1;
    cursor = previous.start - 1;
    if (METHOD_LINE.test(raw) || /\bcurl\s/.test(raw)) break;
    const line = cleanLine(raw);
    if (!line) continue;
    if (HEADING.test(raw.trim())) return line.slice(0, MAX_TITLE);
    plain ||= line;
  }
  return plain.replace(/:$/, "").slice(0, MAX_TITLE);
}

function hostedPath(raw: string): { path: string; absolute: boolean } | null {
  const absolute = /^https?:\/\//i.test(raw) || !raw.startsWith("/");
  const slash = absolute ? raw.indexOf("/", raw.startsWith("http") ? raw.indexOf("//") + 2 : 0) : 0;
  if (slash < 0) return null;
  const path = normalizePath(raw.slice(slash));
  return path ? { path, absolute } : null;
}

function curlCommand(text: string, from: number): string {
  let end = from;
  for (;;) {
    const { end: lineEnd } = lineAround(text, end);
    const line = text.slice(end, lineEnd);
    end = lineEnd;
    if (!/\\\s*$/.test(line) || end >= text.length || end - from > MAX_CURL) break;
    end += 1;
  }
  return text.slice(from, Math.min(end, from + MAX_CURL)).replace(/\\\s*\n/g, " ");
}

export type TextEndpoint = { method: McpHttpMethod; path: string; absolute: boolean; offset: number; title: string };

export function endpointsInText(text: string): TextEndpoint[] {
  const found: TextEndpoint[] = [];
  for (const match of text.matchAll(METHOD_PATH)) {
    const method = methodOf(match[1]!);
    const located = method ? hostedPath(match[2]!) : null;
    if (!method || !located) continue;
    found.push({ method, ...located, offset: match.index, title: titleNear(text, match.index, match[0], false) });
  }
  for (const match of text.matchAll(CURL)) {
    const command = curlCommand(text, match.index);
    const url = [...command.slice(5).matchAll(CURL_URL)].find((candidate) => candidate[2]);
    if (!url) continue;
    const explicit = CURL_METHOD.exec(command)?.[1];
    const method = explicit ? methodOf(explicit) : CURL_DATA.test(command) ? "POST" : "GET";
    const located = method ? hostedPath(url[1]!) : null;
    if (!method || !located) continue;
    found.push({ method, ...located, offset: match.index, title: titleNear(text, match.index, "curl", true) });
  }
  return found.sort((a, b) => a.offset - b.offset);
}

export type TextSection = { heading: string; anchor: string; start: number; end: number };

export function sectionsOf(text: string, title = ""): TextSection[] {
  const sections: TextSection[] = [];
  let heading = title;
  let anchor = "";
  let start = 0;
  let at = 0;
  for (const line of text.split("\n")) {
    const match = HEADING.exec(line.trim());
    if (match && at > start) {
      sections.push({ heading, anchor, start, end: at });
      start = at;
    }
    if (match) {
      anchor = HEADING_ANCHOR.exec(match[1]!)?.[1] ?? "";
      heading = match[1]!.replace(HEADING_ANCHOR, "").trim().slice(0, MAX_TITLE);
    }
    at += line.length + 1;
  }
  if (text.length > start || !sections.length) sections.push({ heading, anchor, start, end: text.length });
  return sections;
}

export function sectionByAnchor(text: string, anchor: string): string | null {
  if (!anchor) return null;
  const section = sectionsOf(text).find((entry) => entry.anchor === anchor);
  return section ? text.slice(section.start, section.end).trim() : null;
}

export function sectionAt(sections: TextSection[], offset: number): string {
  return sections.find((section) => offset >= section.start && offset < section.end)?.heading ?? sections.at(-1)?.heading ?? "";
}

export function apiSignal(text: string): number {
  const words = Math.min(6, (text.match(API_WORDS) ?? []).length);
  const statuses = Math.min(3, (text.match(STATUS_CODE) ?? []).length);
  const paths = Math.min(3, (text.match(PATH_TOKEN) ?? []).length);
  return words + statuses + paths * 2;
}

export function looksLikeApi(text: string): boolean {
  return apiSignal(text) >= API_SIGNAL_MIN;
}

function specBasePath(document: JsonMap): string {
  const servers = Array.isArray(document.servers) ? document.servers : [];
  const first = servers[0] && typeof servers[0] === "object" ? (servers[0] as JsonMap).url : "";
  if (typeof first === "string" && first) {
    const path = URL.canParse(first) ? new URL(first).pathname : first.startsWith("/") ? first : "";
    return normalizePath(path.replace(/\{[^}]*\}/g, "")) ?? "";
  }
  return typeof document.basePath === "string" ? (normalizePath(document.basePath) ?? "") : "";
}

function specPath(raw: string): string | null {
  let value = raw
    .trim()
    .replace(/\{([^{}]*)\}/g, (_match, inner: string) => `{${cleanParamName(inner) || "id"}}`)
    .replace(/\/{2,}/g, "/");
  if (value.length > 1) value = value.replace(/\/+$/, "");
  if (!value.startsWith("/") || value.length > MAX_PATH || value.includes("..") || /\s/.test(value)) return null;
  return value;
}

export function specOperationName(path: string): string {
  const hash = path.indexOf("#");
  return hash >= 0 ? path.slice(hash + 1) : "";
}

export function withoutOperationName(path: string): string {
  const hash = path.indexOf("#");
  return hash >= 0 ? path.slice(0, hash) : path;
}

export function specOperations(document: JsonMap): { method: McpHttpMethod; path: string; title: string }[] {
  const paths = document.paths && typeof document.paths === "object" ? (document.paths as JsonMap) : {};
  const base = specBasePath(document);
  const out: { method: McpHttpMethod; path: string; title: string }[] = [];
  for (const [rawKey, item] of Object.entries(paths)) {
    if (!item || typeof item !== "object") continue;
    const [rawPath = "", ...rest] = rawKey.trim().split("#");
    const fragment = rest.join("#").trim();
    const path = specPath(`${base}${rawPath}`) ?? specPath(rawPath);
    if (!path) continue;
    for (const verb of SPEC_METHODS) {
      const operation = (item as JsonMap)[verb];
      if (!operation || typeof operation !== "object") continue;
      const record = operation as JsonMap;
      const title = [record.summary, record.operationId].find((value): value is string => typeof value === "string" && value.trim() !== "");
      const id = typeof record.operationId === "string" && record.operationId.trim() ? record.operationId : fragment;
      const named = fragment ? `${path}#${cleanToolName(id)}` : path;
      out.push({ method: verb.toUpperCase() as McpHttpMethod, path: named, title: (title ?? "").trim().slice(0, MAX_TITLE) });
    }
  }
  return out;
}

function prefixCandidates(path: string): string[] {
  const segments = path.split("/").filter(Boolean);
  const out: string[] = [];
  for (let size = 1; size <= Math.min(3, segments.length - 1); size += 1) {
    const head = segments.slice(0, size);
    if (head.some((segment) => segment.startsWith("{"))) break;
    out.push(`/${head.join("/")}`);
  }
  return out;
}

export function detectBasePath(found: { method: string; path: string; absolute: boolean }[], address: string): string {
  const given = basePathOf(normalizeBaseUrl(address));
  if (given) return given;
  const keys = new Set(found.map((entry) => operationKey(entry.method, entry.path)));
  const absolutes = found.filter((entry) => entry.absolute).length;
  const scores = new Map<string, { matches: number; absolute: number }>();
  for (const entry of found) {
    for (const prefix of prefixCandidates(entry.path)) {
      const score = scores.get(prefix) ?? { matches: 0, absolute: 0 };
      const stripped = stripPrefix(entry.path, prefix);
      if (stripped !== entry.path && keys.has(operationKey(entry.method, stripped))) score.matches += 1;
      if (entry.absolute) score.absolute += 1;
      scores.set(prefix, score);
    }
  }
  let best = "";
  let bestScore = 0;
  for (const [prefix, score] of scores) {
    const share = absolutes ? score.absolute / absolutes : 0;
    const paired = score.matches > 0 && (share >= 0.5 || score.matches >= 2);
    const named = score.absolute >= 2 && share >= 0.5 && API_BASE.test(prefix);
    if (!paired && !named) continue;
    const value = score.matches * 3 + score.absolute;
    if (value > bestScore || (value === bestScore && prefix.length > best.length)) {
      best = prefix;
      bestScore = value;
    }
  }
  return best;
}

function hintFound(hint: McpEndpointHint, offset: number, order: number): Found | null {
  const method = methodOf(hint.method);
  const located = method ? hostedPath(hint.path) : null;
  if (!method || !located) return null;
  return {
    method,
    ...located,
    absolute: located.absolute || Boolean(hint.host),
    title: hint.section.slice(0, MAX_TITLE),
    source: { url: hint.pageUrl, section: hint.section, anchor: hint.anchor, origin: "hint", offset },
    order,
  };
}

function fitsTemplate(path: string, template: string): boolean {
  if (!template.includes("{") || path.includes("{")) return false;
  const concrete = path.split("/");
  const pattern = template.split("/");
  if (concrete.length !== pattern.length) return false;
  return pattern.every((segment, at) => segment.startsWith("{") || segment.toLowerCase() === concrete[at]!.toLowerCase());
}

export function foldExamples(operations: McpOperation[]): McpOperation[] {
  const templates = [...new Set(operations.filter((operation) => operation.path.includes("{")).map((operation) => operation.path))];
  const byKey = new Map<string, McpOperation>();
  const kept: McpOperation[] = [];
  for (const operation of operations) {
    if (kept.includes(operation)) continue;
    const template = templates.find((candidate) => fitsTemplate(operation.path, candidate));
    const path = template ?? operation.path;
    const key = operationKey(operation.method, path);
    const known = byKey.get(key) ?? operations.find((other) => other !== operation && other.path === path && other.method === operation.method);
    if (known && known !== operation) {
      known.sources.push(...operation.sources.filter((source) => !known.sources.includes(source)));
      if (!known.title && operation.title) known.title = operation.title;
      byKey.set(key, known);
      if (!kept.includes(known)) kept.push(known);
      continue;
    }
    const entry = template ? { ...operation, path } : operation;
    byKey.set(key, entry);
    kept.push(entry);
  }
  return kept;
}

function emptySections(page: InventoryPage, offsets: number[]): string[] {
  return sectionsOf(page.text, page.title)
    .filter((section) => !offsets.some((offset) => offset >= section.start && offset < section.end))
    .filter((section) => looksLikeApi(page.text.slice(section.start, section.end)))
    .map((section) => section.heading || page.title)
    .filter(Boolean)
    .slice(0, MAX_EMPTY_SECTIONS);
}

export type InventoryCollector = {
  addSpec(spec: InventorySpec): void;
  addPage(page: InventoryPage, hints: McpEndpointHint[]): void;
  finish(address: string): McpInventory;
};

export function inventoryCollector(): InventoryCollector {
  const found: Found[] = [];
  const emptyPages: McpEmptyPage[] = [];
  const specs: string[] = [];
  let order = 0;
  return {
    addSpec(spec) {
      specs.push(spec.url);
      for (const operation of specOperations(spec.document)) {
        found.push({
          ...operation,
          absolute: true,
          source: { url: spec.url, section: "", anchor: "", origin: "spec", offset: 0 },
          order: (order += 1),
        });
      }
    },
    addPage(page, hints) {
      if (page.kind === "spec") return;
      const sections = sectionsOf(page.text, page.title);
      const offsets: number[] = [];
      for (const hint of hints) {
        const offset = sections.find((section) => hint.anchor && section.anchor === hint.anchor)?.start ?? -1;
        const entry = hintFound({ ...hint, pageUrl: page.url }, offset, (order += 1));
        if (!entry) continue;
        found.push(entry);
        if (offset >= 0) offsets.push(offset);
      }
      for (const endpoint of endpointsInText(page.text)) {
        offsets.push(endpoint.offset);
        found.push({
          method: endpoint.method,
          path: endpoint.path,
          absolute: endpoint.absolute,
          title: endpoint.title,
          source: { url: page.url, section: sectionAt(sections, endpoint.offset), anchor: "", origin: "text", offset: endpoint.offset },
          order: (order += 1),
        });
      }
      if (emptyPages.length >= MAX_EMPTY_PAGES) return;
      const headings = offsets.length
        ? emptySections(page, offsets)
        : sections
            .map((section) => section.heading)
            .filter(Boolean)
            .slice(0, MAX_EMPTY_SECTIONS);
      if (!offsets.length || headings.length) {
        emptyPages.push({ url: page.url, title: page.title, sections: headings, signal: looksLikeApi(page.text), examined: false });
      }
    },
    finish(address) {
      const basePath = detectBasePath(found, address);
      const operations = new Map<string, McpOperation>();
      for (const entry of [...found].sort((a, b) => a.order - b.order)) {
        const path = stripPrefix(entry.path, basePath);
        const key = operationKey(entry.method, path);
        const known = operations.get(key);
        if (known) {
          if (!known.sources.some((source) => source.url === entry.source.url && source.offset === entry.source.offset)) {
            known.sources.push(entry.source);
          }
          if (!known.title && entry.title) known.title = entry.title;
          continue;
        }
        operations.set(key, {
          id: "",
          method: entry.method,
          path,
          title: entry.title,
          sources: [entry.source],
          status: "pending",
          tool: "",
          code: "",
          reason: "",
          attempts: 0,
        });
      }
      const folded = foldExamples([...operations.values()]).map((operation, index) => ({ ...operation, id: `op${index + 1}` }));
      return { operations: folded, emptyPages, basePath, specs };
    },
  };
}

export function buildInventory(input: {
  pages: InventoryPage[];
  hints: McpEndpointHint[];
  specs: InventorySpec[];
  address: string;
}): McpInventory {
  const collector = inventoryCollector();
  for (const spec of input.specs) collector.addSpec(spec);
  for (const page of input.pages)
    collector.addPage(
      page,
      input.hints.filter((hint) => hint.pageUrl === page.url),
    );
  return collector.finish(input.address);
}

export function addDiscovered(operations: McpOperation[], discovered: McpDiscoveredOperation[], basePath: string): McpOperation[] {
  const keys = new Set(operations.map((operation) => operationKey(operation.method, operation.path)));
  const added: McpOperation[] = [];
  let next = operations.reduce((max, operation) => Math.max(max, Number(operation.id.slice(2)) || 0), 0);
  for (const entry of discovered) {
    const normalized = normalizePath(entry.path);
    if (!normalized) continue;
    const path = stripPrefix(normalized, basePath);
    const key = operationKey(entry.method, path);
    if (keys.has(key)) continue;
    keys.add(key);
    next += 1;
    added.push({
      id: `op${next}`,
      method: entry.method,
      path,
      title: entry.title.slice(0, MAX_TITLE),
      sources: [{ url: entry.url, section: "", anchor: "", origin: "model", offset: -1 }],
      status: "pending",
      tool: "",
      code: "",
      reason: "",
      attempts: 0,
    });
  }
  return added;
}

export function operationContext(text: string, offset: number, otherOffsets: number[]): string {
  if (offset < 0) return text.slice(0, OPERATION_CONTEXT_CHARS);
  const paragraph = text.lastIndexOf("\n\n", offset);
  const above = text.lastIndexOf("\n#", offset);
  const start = Math.max(0, Math.max(paragraph, above, offset - CONTEXT_BEFORE));
  const next = otherOffsets.filter((value) => value > offset + 1).sort((a, b) => a - b)[0];
  const heading = next === undefined ? -1 : text.lastIndexOf("\n#", next);
  const stop = next === undefined ? text.length : heading > offset ? heading : next;
  return text.slice(start, Math.min(text.length, stop, start + OPERATION_CONTEXT_CHARS)).trim();
}

export function toolKey(tool: Pick<HostedTool, "method" | "path">, basePath: string, serverBase: string): string {
  const full = serverBase && !tool.path.startsWith(`${serverBase}/`) ? `${serverBase}${tool.path}` : tool.path;
  return operationKey(tool.method, stripPrefix(stripPrefix(full, basePath), serverBase));
}

export function operationKeyOf(operation: Pick<McpOperation, "method" | "path">, basePath: string, serverBase: string): string {
  return operationKey(operation.method, stripPrefix(stripPrefix(operation.path, basePath), serverBase));
}
