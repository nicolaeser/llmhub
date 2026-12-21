import { convertApiValue } from "@/lib/mcp/api-formats";
import { htmlMarkdown } from "@/lib/mcp/docs-content";
import { readApiDocument } from "@/lib/mcp/openapi";
import { normalizeUrl } from "@/lib/rag/crawl/urls";
import type { JsonMap } from "@/types/gateway";

export const SPEC_PROBES_ROOT = [
  "openapi.json",
  "openapi.yaml",
  "openapi.yml",
  "swagger.json",
  "swagger.yaml",
  "v3/api-docs",
  "v2/api-docs",
  "api-docs",
  "api-docs.json",
  "swagger/v1/swagger.json",
  "api/openapi.json",
  "api/swagger.json",
  ".well-known/openapi.json",
  "openrpc.json",
];
export const SPEC_PROBES_FOLDER = ["openapi.json", "openapi.yaml", "swagger.json", "swagger.yaml", "api-docs", "$metadata"];
export const SEARCH_INDEX_PROBES = ["search/search_index.json", "searchindex.js", "search-index.json"];
export const LLMS_PROBES = ["llms.txt", "llms-full.txt"];
export const SITEMAP_PROBES = ["sitemap.xml", "sitemap_index.xml"];

const MAX_EMBEDDED_CANDIDATES = 2_000;
const MAX_EMBEDDED_BYTES = 40_000_000;
const MAX_HARVEST_CHARS = 2_000_000;
const MAX_HARVEST_LINKS = 5_000;
const MAX_WALK_DEPTH = 40;
const MAX_SPEC_SEARCH_DEPTH = 8;
const PRECHECK_CHARS = 20_000;
const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const SCHEMA_TYPES = new Set(["string", "integer", "number", "boolean", "array", "object", "null"]);
const SPEC_NAME = /(?:openapi|swagger|api[-_]?docs?|api[-_]?spec|api[-_]?schema|apidoc|redoc|asyncapi|spec)[^/]*\.(?:json|ya?ml)$/i;
const SPEC_PATH = /(?:^|\/)(?:openapi|swagger|api-docs|v[23]\/api-docs)(?:\.(?:json|ya?ml))?$/i;
const FORMAT_FILE =
  /(?:\.postman_collection(?:\.json)?|postman[^/]*(?:\/[^/]+)?\.json|openrpc[^/]*\.(?:json|ya?ml)|insomnia[^/]*\.(?:json|ya?ml)|\.(?:graphqls?|gql)|(?:graphql|introspection)[^/]*\.json)$/i;
const FORMAT_PATH = /\/\$metadata$/;
const SPEC_STRING = /["'`]([^"'`\s<>(){}]{2,400})["'`]/g;
const ASSIGNMENT =
  /(?:\b(?:var|let|const)\s+[A-Za-z_$][\w$]*|(?:window|self|globalThis)\.[A-Za-z_$][\w$]*|\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*=\s*(?=[[{])|JSON\.parse\(\s*(?=["'`])/g;
const SPEC_KEYWORDS = /"(?:openapi|swagger|paths|info|path|children|pageProps|props|docs|content|body|markdown|operations?|endpoints?)"\s*:/;
const LINK_KEYS = new Set(["href", "url", "slug", "permalink", "path", "location", "link", "u", "route", "pathname", "as"]);
const TEXT_KEYS = /^(?:title|name|label|description|summary|content|body|text|markdown|md|mdx|html|excerpt|heading|details|value|b|t)$/i;
const LIBRARY_SCRIPT =
  /(?:^|[/._-])(?:ext-all|ext-base|jquery|react(?:-dom)?|vue|angular|polyfills?|vendors?|runtime|framework|webpack|chunk-vendors|bootstrap|lodash|moment|highlight|prism|mathjax|katex|gtag|analytics|gtm|hotjar|sentry|intercom|segment|zone|core-js|swagger-ui-bundle|swagger-ui-standalone-preset|redoc\.standalone|mermaid|algolia|docsearch)(?:[._-][\w.-]*)?\.js$/i;
const DOC_SCRIPT =
  /(?:api|doc|schema|spec|swagger|openapi|redoc|reference|endpoints?|routes?|search|nav|sidebar|manifest|config|initializer|data)/i;

export function apiFormatUrl(url: URL): boolean {
  return FORMAT_FILE.test(url.pathname) || FORMAT_PATH.test(url.pathname);
}

export function specLike(url: URL): boolean {
  return SPEC_NAME.test(url.pathname) || SPEC_PATH.test(url.pathname) || apiFormatUrl(url);
}

export function libraryScript(url: URL): boolean {
  return LIBRARY_SCRIPT.test(url.pathname);
}

export function docsScript(url: URL): boolean {
  return !libraryScript(url) && DOC_SCRIPT.test(url.pathname.split("/").pop() ?? "");
}

export function folderOf(url: URL): string {
  return url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1) || "/";
}

export function probeFolders(start: URL, levels = 3): string[] {
  const folders: string[] = [];
  let folder = folderOf(start);
  for (let level = 0; level < levels; level += 1) {
    if (!folders.includes(folder)) folders.push(folder);
    if (folder === "/") break;
    folder = folder.slice(0, folder.slice(0, -1).lastIndexOf("/") + 1) || "/";
  }
  if (!folders.includes("/")) folders.push("/");
  return folders;
}

export function probeUrls(start: URL, names: string[], folders: string[]): URL[] {
  const seen = new Set<string>();
  const urls: URL[] = [];
  for (const folder of folders) {
    for (const name of names) {
      const url = new URL(`${start.origin}${folder}${name}`);
      if (!seen.has(url.href)) {
        seen.add(url.href);
        urls.push(url);
      }
    }
  }
  return urls;
}

function absolute(value: string, base: URL): URL | null {
  const href = normalizeUrl(value, base);
  return href ? new URL(href) : null;
}

export function llmsLinks(text: string, base: URL): URL[] {
  const found = new Map<string, URL>();
  const add = (value: string) => {
    const url = absolute(value, base);
    if (url && !found.has(url.href)) found.set(url.href, url);
  };
  for (const match of text.matchAll(/\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) add(match[1]!);
  for (const match of text.matchAll(/(?:^|\s)(https?:\/\/[^\s)<>"'`]+)/gm)) add(match[1]!.replace(/[.,;:]+$/, ""));
  return [...found.values()];
}

export function specUrlsInText(text: string, base: URL): URL[] {
  const found = new Map<string, URL>();
  const add = (value: string) => {
    const url = absolute(value, base);
    if (url && !found.has(url.href)) found.set(url.href, url);
  };
  for (const match of text.matchAll(SPEC_STRING)) {
    const url = absolute(match[1]!, base);
    if (url && specLike(url)) add(url.href);
  }
  for (const match of text.matchAll(
    /\b(?:url|configUrl|specUrl|spec-url|spec_url|apiDescriptionUrl|openapiUrl|schemaUrl)\s*["']?\s*[:=]\s*["'`]([^"'`\s]{1,400})["'`]/g,
  )) {
    add(match[1]!);
  }
  for (const match of text.matchAll(/\burls\s*["']?\s*:\s*\[([\s\S]{0,20000}?)\]/g)) {
    for (const entry of match[1]!.matchAll(/\burl["']?\s*:\s*["'`]([^"'`\s]{1,400})["'`]/g)) add(entry[1]!);
  }
  for (const match of text.matchAll(/\b(?:Redoc\.init|SwaggerUIBundle|createRedoc)\(\s*["'`]([^"'`\s]{1,400})["'`]/g)) add(match[1]!);
  return [...found.values()].filter((url) => !/\.(?:js|mjs|css|html?|png|svg|ico)$/i.test(url.pathname));
}

function stringEnd(source: string, at: number): number {
  const quote = source[at]!;
  for (let index = at + 1; index < source.length; index += 1) {
    const char = source[index]!;
    if (char === "\\") index += 1;
    else if (char === quote) return index;
  }
  return -1;
}

function balancedEnd(source: string, at: number, limit: number): number {
  let depth = 0;
  const stop = Math.min(source.length, at + limit);
  for (let index = at; index < stop; index += 1) {
    const char = source[index]!;
    if (char === '"' || char === "'" || char === "`") {
      const end = stringEnd(source, index);
      if (end < 0) return -1;
      index = end;
    } else if (char === "[" || char === "{") depth += 1;
    else if (char === "]" || char === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function jsStringValue(literal: string): string | null {
  const quote = literal[0];
  if (quote === '"') {
    const value = parseJson(literal);
    return typeof value === "string" ? value : null;
  }
  const inner = literal.slice(1, -1);
  if (quote === "`" && inner.includes("${")) return null;
  const value = parseJson(
    `"${inner
      .replace(/\\'/g, "'")
      .replace(/\\`/g, "`")
      .replace(/(?<!\\)"/g, '\\"')
      .replace(/\n/g, "\\n")}"`,
  );
  return typeof value === "string" ? value : null;
}

export function embeddedJson(source: string): unknown[] {
  const trimmed = source.trim();
  if (/^[[{]/.test(trimmed)) {
    const whole = parseJson(trimmed);
    if (whole !== undefined) return [whole];
  }
  const values: unknown[] = [];
  let candidates = 0;
  let resumeAt = 0;
  for (const match of source.matchAll(ASSIGNMENT)) {
    const at = match.index! + match[0].length;
    if (at < resumeAt) continue;
    if (++candidates > MAX_EMBEDDED_CANDIDATES) break;
    const opener = source[at];
    if (opener === '"' || opener === "'" || opener === "`") {
      const end = stringEnd(source, at);
      if (end < 0) continue;
      const text = jsStringValue(source.slice(at, end + 1));
      const value = text && /^\s*[[{]/.test(text) && SPEC_KEYWORDS.test(text.slice(0, PRECHECK_CHARS)) ? parseJson(text) : undefined;
      if (value !== undefined) {
        values.push(value);
        resumeAt = end;
      }
      continue;
    }
    if (!/^[[{]\s*(?:"|[[{\]}]|$)/.test(source.slice(at, at + 40).replace(/\s+/g, ""))) continue;
    if (!SPEC_KEYWORDS.test(source.slice(at, at + PRECHECK_CHARS))) continue;
    const end = balancedEnd(source, at, MAX_EMBEDDED_BYTES);
    if (end < 0) continue;
    const value = parseJson(source.slice(at, end + 1));
    if (value !== undefined) {
      values.push(value);
      resumeAt = end;
    }
  }
  return values;
}

function asMap(value: unknown): JsonMap | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

function treeNode(value: unknown): boolean {
  const node = asMap(value);
  if (!node || typeof node.path !== "string") return false;
  const info = asMap(node.info);
  if (info && HTTP_METHODS.some((method) => asMap(info[method]))) return true;
  return Array.isArray(node.children) && node.children.some(treeNode);
}

export function apiTree(value: unknown): JsonMap[] | null {
  const list = Array.isArray(value) ? value : asMap(value) && treeNode(value) ? [value] : null;
  if (!list?.length || !list.every((entry) => asMap(entry) && typeof (entry as JsonMap).path === "string")) return null;
  return list.some(treeNode) ? (list as JsonMap[]) : null;
}

function flag(value: unknown): boolean {
  return value === true || value === 1 || value === "1";
}

function openApiSchema(value: unknown, depth = 0): JsonMap {
  const raw = asMap(value);
  if (!raw || depth > 6) return {};
  const schema: JsonMap = {};
  const type = typeof raw.type === "string" ? raw.type : "";
  if (SCHEMA_TYPES.has(type)) schema.type = type;
  else if (type) schema.type = "string";
  if (typeof raw.description === "string") schema.description = raw.description;
  if (typeof raw.format === "string" && !raw.format.includes("-")) schema.format = raw.format;
  if (typeof raw.format === "string" && raw.format.includes("-")) schema["x-format"] = raw.format;
  if (Array.isArray(raw.enum)) schema.enum = raw.enum.filter((entry) => ["string", "number", "boolean"].includes(typeof entry));
  if (raw.default !== undefined && ["string", "number", "boolean"].includes(typeof raw.default)) schema.default = raw.default;
  for (const key of ["minimum", "maximum", "minLength", "maxLength", "pattern"] as const) {
    if (raw[key] !== undefined && ["string", "number"].includes(typeof raw[key])) schema[key] = raw[key];
  }
  if (schema.type === "array" && raw.items) schema.items = openApiSchema(raw.items, depth + 1);
  const properties = asMap(raw.properties);
  if (properties) {
    schema.type ??= "object";
    schema.properties = Object.fromEntries(Object.entries(properties).map(([key, entry]) => [key, openApiSchema(entry, depth + 1)]));
    const required = Object.entries(properties)
      .filter(([, entry]) => asMap(entry) && !flag(asMap(entry)!.optional))
      .map(([key]) => key);
    if (required.length) schema.required = required;
  }
  return schema;
}

function operationOf(method: string, path: string, info: JsonMap): JsonMap {
  const parameters = asMap(asMap(info.parameters)?.properties) ?? {};
  const pathNames = new Set([...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]!));
  const params: JsonMap[] = [...pathNames].map((name) => ({
    name,
    in: "path",
    required: true,
    schema: openApiSchema(parameters[name] ?? { type: "string" }),
    ...(typeof asMap(parameters[name])?.description === "string" ? { description: asMap(parameters[name])!.description } : {}),
  }));
  const rest = Object.entries(parameters).filter(([name]) => !pathNames.has(name));
  const operation: JsonMap = {
    operationId: `${method.toLowerCase()}${path.replace(/[{}]/g, "").replace(/[^A-Za-z0-9]+(.)?/g, (_, next: string | undefined) => (next ?? "").toUpperCase())}`,
    summary: typeof info.description === "string" ? info.description.split("\n")[0]!.slice(0, 200) : `${method} ${path}`,
  };
  const notes = [typeof info.description === "string" ? info.description : ""];
  const permissions = asMap(info.permissions);
  if (permissions && typeof permissions.description === "string") notes.push(`Permissions: ${permissions.description}`);
  else if (permissions && typeof permissions.check !== "undefined") notes.push(`Permissions: ${JSON.stringify(permissions.check)}`);
  if (flag(info.protected)) notes.push("Runs as a protected call.");
  operation.description = notes.filter(Boolean).join("\n\n");
  if (method === "GET" || method === "DELETE" || method === "HEAD") {
    for (const [name, entry] of rest) {
      params.push({
        name,
        in: "query",
        required: !flag(asMap(entry)?.optional),
        schema: openApiSchema(entry),
        ...(typeof asMap(entry)?.description === "string" ? { description: asMap(entry)!.description } : {}),
      });
    }
  } else if (rest.length) {
    const body = openApiSchema({ type: "object", properties: Object.fromEntries(rest) });
    operation.requestBody = {
      required: Array.isArray(body.required) && body.required.length > 0,
      content: { "application/json": { schema: body } },
    };
  }
  if (params.length) operation.parameters = params;
  const returns = asMap(info.returns);
  operation.responses = {
    "200": { description: "OK", ...(returns ? { content: { "application/json": { schema: openApiSchema(returns) } } } : {}) },
  };
  return operation;
}

export function apiTreeOpenApi(tree: JsonMap[], title: string): JsonMap {
  const paths: JsonMap = {};
  const visit = (node: JsonMap, depth: number) => {
    if (depth > MAX_WALK_DEPTH || typeof node.path !== "string") return;
    const path = node.path.startsWith("/") ? node.path : `/${node.path}`;
    const info = asMap(node.info);
    if (info) {
      for (const method of HTTP_METHODS) {
        const entry = asMap(info[method]);
        if (!entry) continue;
        const item = (asMap(paths[path]) ?? {}) as JsonMap;
        item[method.toLowerCase()] = operationOf(method, path, entry);
        paths[path] = item;
      }
    }
    if (Array.isArray(node.children)) for (const child of node.children) if (asMap(child)) visit(child as JsonMap, depth + 1);
  };
  for (const node of tree) visit(node, 0);
  return {
    openapi: "3.0.3",
    info: { title, version: "1", description: "Converted from the API schema embedded in the documentation page." },
    servers: [{ url: "/api2/json" }],
    paths,
  };
}

export type EmbeddedSpec = { document: JsonMap; converted: boolean };

export function specsIn(value: unknown, title: string): EmbeddedSpec[] {
  const found: EmbeddedSpec[] = [];
  const tree = apiTree(value);
  if (tree) return [{ document: apiTreeOpenApi(tree, title), converted: true }];
  const visit = (node: unknown, depth: number) => {
    if (depth > MAX_SPEC_SEARCH_DEPTH || found.length >= 5) return;
    if (Array.isArray(node)) {
      for (const entry of node.slice(0, 200)) visit(entry, depth + 1);
      return;
    }
    const map = asMap(node);
    if (!map) return;
    if ((typeof map.openapi === "string" || map.swagger !== undefined) && asMap(map.paths)) {
      found.push({ document: map, converted: false });
      return;
    }
    const converted = depth <= 3 ? convertApiValue(map, { skip: ["har"] }) : null;
    if (converted) {
      found.push({ document: converted, converted: true });
      return;
    }
    for (const entry of Object.values(map)) {
      if (typeof entry === "string" && entry.length > 40 && /^\s*\{/.test(entry) && /"(?:openapi|swagger)"/.test(entry.slice(0, 2000))) {
        const document = readApiDocument(entry);
        if (document) found.push({ document, converted: false });
      } else visit(entry, depth + 1);
    }
  };
  visit(value, 0);
  return found;
}

function looksLikeProse(value: string): boolean {
  const text = value.trim();
  if (text.length < 3 || text.length > 200_000) return false;
  if (/^(?:https?:)?\/\//.test(text) || (/^[\w$.-]+$/.test(text) && !/\s/.test(text))) return false;
  if (/^[A-Za-z0-9+/=]{60,}$/.test(text)) return false;
  if (/^[\w-]+(?:\s+[\w-]+){0,2}$/.test(text) && /[-_]/.test(text) && text === text.toLowerCase()) return false;
  return /\s/.test(text) || text.length >= 24;
}

function pathLike(value: string): boolean {
  return (
    /^\/(?!\/)[\w\-./~%@+]*$/.test(value) &&
    value.length < 400 &&
    !/\.(?:js|mjs|css|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|map|json)$/i.test(value)
  );
}

export type Harvest = { text: string; links: URL[] };

export function harvestEmbedded(values: unknown[], base: URL): Harvest {
  const parts: string[] = [];
  const seenText = new Set<string>();
  const links = new Map<string, URL>();
  let size = 0;
  const visit = (node: unknown, key: string, depth: number) => {
    if (depth > MAX_WALK_DEPTH || size >= MAX_HARVEST_CHARS) return;
    if (typeof node === "string") {
      if ((LINK_KEYS.has(key) || key === "") && pathLike(node) && links.size < MAX_HARVEST_LINKS) {
        const url = absolute(node, base);
        if (url) links.set(url.href, url);
        return;
      }
      if (!TEXT_KEYS.test(key) && !(key === "" && looksLikeProse(node) && node.length >= 40)) return;
      if (!looksLikeProse(node)) return;
      const text = /<\/?(?:p|div|h[1-6]|ul|li|table|pre|code|br)\b/i.test(node) ? htmlMarkdown(node) : node.trim();
      if (!text || seenText.has(text)) return;
      seenText.add(text);
      parts.push(text);
      size += text.length;
      return;
    }
    if (Array.isArray(node)) {
      for (const entry of node) visit(entry, key === "" ? "" : key, depth + 1);
      return;
    }
    const map = asMap(node);
    if (!map) return;
    for (const [name, entry] of Object.entries(map)) visit(entry, name, depth + 1);
  };
  for (const value of values) visit(value, "", 0);
  return { text: parts.join("\n\n").slice(0, MAX_HARVEST_CHARS), links: [...links.values()] };
}

export function searchIndexUrls(text: string, indexUrl: URL): URL[] {
  const found = new Map<string, URL>();
  const root = new URL(indexUrl);
  if (/\/search\/search_index\.json$/.test(root.pathname)) root.pathname = root.pathname.replace(/search\/search_index\.json$/, "");
  else root.pathname = root.pathname.replace(/[^/]*$/, "");
  const add = (value: string) => {
    if (/^(?:#|mailto:|javascript:)/i.test(value)) return;
    const url = absolute(value.replace(/^\.\//, "") || root.href, root);
    if (url && !found.has(url.href)) found.set(url.href, url);
  };
  const sphinx = /Search\.setIndex\(\s*(\{[\s\S]*\})\s*\)\s*;?\s*$/.exec(text.trim());
  const value = sphinx ? parseJson(sphinx[1]!) : parseJson(text.trim());
  const map = asMap(value);
  if (map && Array.isArray(map.docnames)) {
    const filenames = Array.isArray(map.filenames) ? map.filenames : [];
    map.docnames.forEach((name, index) => {
      if (typeof name !== "string") return;
      const file = typeof filenames[index] === "string" ? (filenames[index] as string) : "";
      add(file && /\.html?$/.test(file) ? file : `${name}.html`);
    });
    return [...found.values()];
  }
  if (map && Array.isArray(map.docs)) {
    for (const doc of map.docs) {
      const location = asMap(doc)?.location;
      if (typeof location === "string") add(location.split("#")[0]! || "./");
    }
    return [...found.values()];
  }
  const visit = (node: unknown, key: string, depth: number) => {
    if (depth > 8) return;
    if (typeof node === "string") {
      if (LINK_KEYS.has(key) && (pathLike(node.split("#")[0]!) || /^https?:\/\//.test(node))) add(node.split("#")[0]!);
      return;
    }
    if (Array.isArray(node)) for (const entry of node) visit(entry, key, depth + 1);
    else if (asMap(node)) for (const [name, entry] of Object.entries(node as JsonMap)) visit(entry, name, depth + 1);
  };
  visit(value, "", 0);
  return [...found.values()];
}

export function swaggerConfigUrls(value: unknown, base: URL): URL[] {
  const map = asMap(value);
  if (!map) return [];
  const urls: URL[] = [];
  const add = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const url = absolute(raw, base);
    if (url) urls.push(url);
  };
  add(map.url);
  if (Array.isArray(map.urls)) for (const entry of map.urls) add(asMap(entry)?.url);
  if (typeof map.configUrl === "string") add(map.configUrl);
  return urls;
}
