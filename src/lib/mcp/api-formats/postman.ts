import {
  bodyFromText,
  collectionDocument,
  headerAuth,
  queryAuth,
  requiredHint,
  splitTemplateUrl,
  variablesOf,
  type SampleAuth,
  type SampleBody,
  type SampleField,
  type SampleParam,
  type SampleRequest,
  type SampleResponse,
} from "@/lib/mcp/api-formats/requests";
import { asList, asMap, clip, text } from "@/lib/mcp/api-formats/shared";
import type { JsonMap } from "@/types/gateway";

const MAX_DEPTH = 12;
const MAX_ITEMS = 5_000;
const SCHEMA_URL = /^https?:\/\/schema\.(?:get)?postman\.com\/json\/collection\/v2/i;

export function isPostman(value: unknown): value is JsonMap {
  const root = asMap(value);
  const info = asMap(root?.info);
  if (!root || !info || !Array.isArray(root.item)) return false;
  return (
    SCHEMA_URL.test(text(info.schema)) ||
    typeof info._postman_id === "string" ||
    (typeof info.name === "string" && root.item.some((entry) => asMap(entry)?.request || asMap(entry)?.item))
  );
}

function description(value: unknown): string {
  if (typeof value === "string") return value.trim();
  return text(asMap(value)?.content);
}

function keyValues(value: unknown): SampleParam[] {
  if (typeof value === "string") {
    return value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("//"))
      .map((line) => {
        const at = line.indexOf(":");
        return {
          name: (at >= 0 ? line.slice(0, at) : line).trim(),
          value: at >= 0 ? line.slice(at + 1).trim() : "",
          description: "",
          required: true,
        };
      });
  }
  return asList(value).flatMap((entry) => {
    const map = asMap(entry);
    const name = text(map?.key) || text(map?.name);
    if (!map || !name) return [];
    const note = description(map.description);
    return [{ name, value: text(map.value), description: note, required: map.disabled !== true && requiredHint(note) }];
  });
}

function authOf(value: unknown): SampleAuth | null | undefined {
  const auth = asMap(value);
  if (!auth) return undefined;
  const type = text(auth.type).toLowerCase();
  if (type === "noauth") return null;
  if (type === "bearer" || type === "jwt") return { type: "bearer" };
  if (type === "basic") return { type: "basic" };
  if (type === "oauth2" || type === "oauth1") return { type: "oauth2" };
  if (type === "apikey") {
    const fields = new Map<string, string>();
    const raw = auth.apikey;
    if (Array.isArray(raw)) for (const entry of raw) fields.set(text(asMap(entry)?.key), text(asMap(entry)?.value));
    else for (const [key, entry] of Object.entries(asMap(raw) ?? {})) fields.set(key, text(entry));
    const name = fields.get("key") || "X-API-Key";
    const place = fields.get("in") === "query" ? "query" : "header";
    return { type: "apikey", name, in: place };
  }
  return undefined;
}

function urlOf(value: unknown): { raw: string; query: SampleParam[]; variables: SampleParam[] } {
  if (typeof value === "string") return { raw: value, query: [], variables: [] };
  const url = asMap(value);
  if (!url) return { raw: "", query: [], variables: [] };
  let raw = text(url.raw);
  if (!raw) {
    const host = Array.isArray(url.host) ? url.host.map(text).join(".") : text(url.host);
    const path = Array.isArray(url.path)
      ? url.path.map((part) => (typeof part === "string" ? part : text(asMap(part)?.value))).join("/")
      : text(url.path);
    const protocol = text(url.protocol);
    raw = `${protocol ? `${protocol}://` : ""}${host}${path ? `/${path}` : ""}`;
  }
  return { raw, query: keyValues(url.query), variables: keyValues(url.variable) };
}

function bodyOf(value: unknown, headers: SampleParam[]): SampleBody | null {
  const body = asMap(value);
  if (!body || body.disabled === true) return null;
  const mode = text(body.mode);
  const contentType = headers.find((header) => header.name.toLowerCase() === "content-type")?.value ?? "";
  if (mode === "raw") {
    const language = text(asMap(asMap(body.options)?.raw)?.language).toLowerCase();
    return bodyFromText(contentType, typeof body.raw === "string" ? body.raw : "", language);
  }
  if (mode === "urlencoded" || mode === "formdata") {
    const fields: SampleField[] = asList(body[mode]).flatMap((entry) => {
      const map = asMap(entry);
      const name = text(map?.key);
      if (!map || !name) return [];
      const note = description(map.description);
      return [
        {
          name,
          value: text(map.value),
          description: note,
          required: map.disabled !== true && requiredHint(note),
          file: text(map.type) === "file",
        },
      ];
    });
    return { kind: mode === "formdata" ? "multipart" : "form", fields };
  }
  if (mode === "file") return { kind: "binary", contentType: contentType || "application/octet-stream" };
  if (mode === "graphql") {
    const graphql = asMap(body.graphql);
    const query = text(graphql?.query);
    if (!query) return null;
    const variables = typeof graphql?.variables === "string" ? parseVariables(graphql.variables) : graphql?.variables;
    return { kind: "graphql", query, variables: variables === undefined || variables === null ? [] : [variables] };
  }
  return null;
}

function parseVariables(raw: string): unknown {
  try {
    return raw.trim() ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

function responsesOf(value: unknown): SampleResponse[] {
  return asList(value).flatMap((entry) => {
    const response = asMap(entry);
    if (!response) return [];
    const status = typeof response.code === "number" ? response.code : Number(text(response.code)) || 200;
    const headers = keyValues(response.header);
    const contentType =
      headers
        .find((header) => header.name.toLowerCase() === "content-type")
        ?.value.split(";")[0]
        ?.trim() ?? "";
    const body = typeof response.body === "string" ? response.body.trim() : "";
    let samples: unknown[] = [];
    if (body && (/json/i.test(contentType) || text(response._postman_previewlanguage) === "json" || /^[[{]/.test(body))) {
      try {
        samples = [JSON.parse(body)];
      } catch {
        samples = [];
      }
    }
    return [
      {
        status,
        description: text(response.status) || text(response.name),
        contentType: contentType || (samples.length ? "application/json" : ""),
        samples,
      },
    ];
  });
}

type Walk = { variables: Map<string, string>; requests: SampleRequest[]; count: number };

function requestOf(walk: Walk, item: JsonMap, tags: string[], inherited: SampleAuth | null | undefined): SampleRequest | null {
  const request = typeof item.request === "string" ? { url: item.request, method: "GET" } : asMap(item.request);
  if (!request) return null;
  const url = urlOf(request.url);
  const split = splitTemplateUrl(url.raw, walk.variables);
  if (!split) return null;
  const headers = keyValues(request.header);
  const query = url.query.length ? url.query : split.query;
  const variables = new Map(url.variables.map((entry) => [entry.name, entry]));
  const pathParams = split.pathParams.map((name) => variables.get(name) ?? { name, value: "", description: "", required: true });
  const explicit = authOf(request.auth);
  const auth = explicit !== undefined ? explicit : inherited !== undefined ? inherited : (headerAuth(headers) ?? queryAuth(query) ?? undefined);
  return {
    name: text(item.name),
    description: clip(description(request.description) || description(item.description), 4_000),
    tags,
    method: text(request.method) || "GET",
    server: split.server,
    path: split.path,
    pathParams,
    query,
    headers,
    body: bodyOf(request.body, headers),
    auth,
    responses: responsesOf(item.response),
  };
}

function walkItems(walk: Walk, items: unknown, tags: string[], auth: SampleAuth | null | undefined, depth: number): void {
  if (depth > MAX_DEPTH) return;
  for (const entry of asList(items)) {
    if (walk.count >= MAX_ITEMS) return;
    const item = asMap(entry);
    if (!item) continue;
    walk.count += 1;
    if (Array.isArray(item.item)) {
      const folderAuth = authOf(item.auth);
      const name = text(item.name);
      walkItems(walk, item.item, name ? [...tags, name] : tags, folderAuth !== undefined ? folderAuth : auth, depth + 1);
      continue;
    }
    const request = requestOf(walk, item, tags.length ? [tags.join(" / ")] : [], auth);
    if (request) walk.requests.push(request);
  }
}

export function postmanToOpenApi(root: JsonMap): JsonMap | null {
  const info = asMap(root.info) ?? {};
  const walk: Walk = { variables: variablesOf(root.variable), requests: [], count: 0 };
  const auth = authOf(root.auth);
  walkItems(walk, root.item, [], auth, 0);
  const tags = asList(root.item).flatMap((entry) => {
    const folder = asMap(entry);
    const name = text(folder?.name);
    if (!folder || !Array.isArray(folder.item) || !name) return [];
    const note = description(folder.description);
    return [note ? { name, description: clip(note, 1_000) } : { name }];
  });
  return collectionDocument({
    title: text(info.name) || "Postman collection",
    description: description(info.description),
    requests: walk.requests,
    auth: auth ?? null,
    tags,
  });
}
