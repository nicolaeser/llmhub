import {
  collectionDocument,
  headerAuth,
  mostCommon,
  usableMethod,
  type SampleAuth,
  type SampleBody,
  type SampleField,
  type SampleParam,
  type SampleRequest,
  type SampleResponse,
} from "@/lib/mcp/api-formats/requests";
import { asList, asMap, MAX_SAMPLES, parseJsonSafe, snakeName, text } from "@/lib/mcp/api-formats/shared";
import type { JsonMap } from "@/types/gateway";

const MAX_ENTRIES = 5_000;
const MAX_BODY_CHARS = 200_000;
const ASSET = /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|svg|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg|pdf|zip|gz|wasm|html?|txt)$/i;
const API_MEDIA = /json|xml|x-www-form-urlencoded|multipart\/form-data|graphql/i;
const PAGE_MEDIA = /text\/html|javascript|text\/css|image\/|font\/|video\/|audio\//i;
const NUMERIC = /^\d+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_ID = /^[0-9a-f]{8,}$/i;
const OPAQUE_ID = /^[A-Za-z0-9_-]{16,}$/;
const TRACKING_HOST =
  /(?:google-analytics|googletagmanager|doubleclick|segment\.io|sentry\.io|hotjar|mixpanel|amplitude|intercom|facebook\.com\/tr|clarity\.ms|newrelic|datadoghq)/i;
const TRACKING_PATH = /(?:^|\/)(?:collect|beacon|telemetry|analytics|track|events?|log|metrics|pixel|rum)(?:$|\/)/i;
const API_KEY_QUERY =
  /^(?:api[-_]?key|apikey|key|access[-_]?token|auth[-_]?token|token|sig|signature|session(?:id)?|sid|jwt|password|passwd|client[-_]?secret)$/i;

export function isHar(value: unknown): value is JsonMap {
  const log = asMap(asMap(value)?.log);
  return Boolean(
    log &&
    Array.isArray(log.entries) &&
    (typeof log.version === "string" || asMap(log.creator) || log.entries.some((entry) => asMap(asMap(entry)?.request))),
  );
}

function headerList(value: unknown): SampleParam[] {
  return asList(value).flatMap((entry) => {
    const map = asMap(entry);
    const name = text(map?.name);
    return map && name ? [{ name, value: text(map.value), description: "", required: false }] : [];
  });
}

function headerValue(headers: SampleParam[], name: string): string {
  return headers.find((header) => header.name.toLowerCase() === name)?.value ?? "";
}

function idSegment(segment: string): boolean {
  if (NUMERIC.test(segment) || UUID.test(segment)) return true;
  if (HEX_ID.test(segment) && /\d/.test(segment) && /[a-f]/i.test(segment)) return true;
  return OPAQUE_ID.test(segment) && /\d/.test(segment) && /[A-Za-z]/.test(segment) && !/^[a-z]+(?:[-_][a-z]+)*$/.test(segment);
}

function singular(word: string): string {
  if (/ies$/i.test(word)) return `${word.slice(0, -3)}y`;
  if (/(?:ses|xes|zes|ches|shes)$/i.test(word)) return word.slice(0, -2);
  if (/s$/i.test(word) && !/ss$/i.test(word)) return word.slice(0, -1);
  return word;
}

function templatePath(pathname: string): { path: string; params: string[] } {
  const params: string[] = [];
  const segments = pathname.split("/").filter(Boolean);
  const out = segments.map((raw, index) => {
    const segment = decodeSafe(raw);
    if (!idSegment(segment)) return segment.replace(/[{}]/g, "");
    const previous = index > 0 && !idSegment(decodeSafe(segments[index - 1]!)) ? snakeName(singular(decodeSafe(segments[index - 1]!))) : "";
    let name = previous ? `${previous}_id` : "id";
    if (!/^[a-z]/.test(name)) name = "id";
    for (let suffix = 2; params.includes(name); suffix += 1) name = `${previous || "id"}_${suffix}`;
    params.push(name);
    return `{${name}}`;
  });
  return { path: `/${out.join("/")}`, params };
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

type Entry = { method: string; url: URL; headers: SampleParam[]; query: SampleParam[]; post: JsonMap | null; response: JsonMap | null };

function apiLike(entry: Entry): boolean {
  if (ASSET.test(entry.url.pathname) || TRACKING_HOST.test(entry.url.hostname) || TRACKING_PATH.test(entry.url.pathname)) return false;
  const responseType = text(asMap(entry.response?.content)?.mimeType);
  const requestType = text(entry.post?.mimeType);
  if (PAGE_MEDIA.test(responseType) && !API_MEDIA.test(requestType)) return false;
  if (API_MEDIA.test(responseType) || API_MEDIA.test(requestType)) return true;
  const accept = headerValue(entry.headers, "accept");
  return /json|xml/i.test(accept) || Boolean(headerValue(entry.headers, "x-requested-with"));
}

function entryOf(value: unknown): Entry | null {
  const entry = asMap(value);
  const request = asMap(entry?.request);
  if (!entry || !request) return null;
  const method = usableMethod(text(request.method));
  const raw = text(request.url);
  if (!method || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const query = headerList(request.queryString);
  if (!query.length) for (const [name, value] of url.searchParams) query.push({ name, value, description: "", required: false });
  return { method, url, headers: headerList(request.headers), query, post: asMap(request.postData), response: asMap(entry.response) };
}

function textBody(post: JsonMap | null): string {
  const body = typeof post?.text === "string" ? post.text : "";
  return body.length > MAX_BODY_CHARS ? "" : body;
}

function bodySample(entry: Entry): SampleBody | null {
  const post = entry.post;
  if (!post) return null;
  const mimeType = text(post.mimeType).split(";")[0]!.trim().toLowerCase();
  const params = asList(post.params);
  if (mimeType === "multipart/form-data" || mimeType === "application/x-www-form-urlencoded" || params.length) {
    const fields: SampleField[] = params.flatMap((raw) => {
      const map = asMap(raw);
      const name = text(map?.name);
      return map && name ? [{ name, value: text(map.value), description: "", required: true, file: Boolean(text(map.fileName)) }] : [];
    });
    if (!fields.length && mimeType === "application/x-www-form-urlencoded") {
      for (const [name, value] of new URLSearchParams(textBody(post)))
        fields.push({ name, value, description: "", required: true, file: false });
    }
    return { kind: mimeType === "multipart/form-data" ? "multipart" : "form", fields };
  }
  const body = textBody(post);
  if (/json/.test(mimeType) || /^[[{]/.test(body.trim())) {
    const parsed = parseJsonSafe(body);
    return { kind: "json", contentType: /json/.test(mimeType) ? mimeType : "application/json", samples: parsed === undefined ? [] : [parsed] };
  }
  if (/xml/.test(mimeType)) return { kind: "xml", contentType: mimeType };
  return body.trim() ? { kind: "text", contentType: mimeType || "text/plain" } : null;
}

function responseSample(entry: Entry): SampleResponse | null {
  const response = entry.response;
  if (!response) return null;
  const status = typeof response.status === "number" ? response.status : 0;
  if (status < 100) return null;
  const content = asMap(response.content);
  const mimeType = text(content?.mimeType).split(";")[0]!.trim().toLowerCase();
  const body =
    typeof content?.text === "string" && content.text.length <= MAX_BODY_CHARS && text(content.encoding) !== "base64" ? content.text : "";
  const parsed = /json/.test(mimeType) && body ? parseJsonSafe(body) : undefined;
  return {
    status,
    description: text(response.statusText) || `HTTP ${status}`,
    contentType: mimeType,
    samples: parsed === undefined ? [] : [parsed],
  };
}

function mergeBodies(left: SampleBody | null, right: SampleBody | null): SampleBody | null {
  if (!left) return right;
  if (!right || left.kind !== right.kind) return left;
  if (left.kind === "json" && right.kind === "json") return { ...left, samples: [...left.samples, ...right.samples].slice(0, MAX_SAMPLES) };
  if ((left.kind === "form" || left.kind === "multipart") && (right.kind === "form" || right.kind === "multipart")) {
    const names = new Set(right.fields.map((field) => field.name));
    const fields = left.fields.map((field) => ({ ...field, required: field.required && names.has(field.name) }));
    for (const field of right.fields) if (!fields.some((known) => known.name === field.name)) fields.push({ ...field, required: false });
    return { kind: left.kind, fields };
  }
  return left;
}

function authOf(entries: Entry[]): SampleAuth | null {
  const found = entries.map((entry) => headerAuth(entry.headers)).filter((auth): auth is SampleAuth => Boolean(auth));
  if (found.length) return JSON.parse(mostCommon(found.map((auth) => JSON.stringify(auth)))) as SampleAuth;
  const query = entries.flatMap((entry) =>
    entry.query.filter((param) => /^(?:api[-_]?key|apikey|key|access[-_]?token)$/i.test(param.name)).map((param) => param.name),
  );
  const name = mostCommon(query);
  return name ? { type: "apikey", name, in: "query" } : null;
}

function nameOf(method: string, path: string): string {
  const words = path.split("/").filter((segment) => segment && !segment.startsWith("{"));
  const last = words.at(-1) ?? "root";
  const byId = /\}$/.test(path);
  const verb = method === "GET" ? (byId ? "get" : "list") : method === "POST" ? "create" : method === "DELETE" ? "delete" : "update";
  return `${verb} ${byId || method !== "GET" ? singular(last) : last}`;
}

export function harToOpenApi(root: JsonMap): JsonMap | null {
  const log = asMap(root.log) ?? {};
  const entries = asList(log.entries)
    .slice(0, MAX_ENTRIES)
    .flatMap((raw) => entryOf(raw) ?? [])
    .filter(apiLike);
  if (!entries.length) return null;
  const origin = mostCommon(entries.map((entry) => entry.url.origin));
  const kept = entries.filter((entry) => entry.url.origin === origin);
  const auth = authOf(kept);
  const groups = new Map<string, { method: string; path: string; params: string[]; entries: Entry[] }>();
  for (const entry of kept) {
    const { path, params } = templatePath(entry.url.pathname);
    const key = `${entry.method} ${path}`;
    const group = groups.get(key) ?? { method: entry.method, path, params, entries: [] };
    group.entries.push(entry);
    groups.set(key, group);
  }
  const requests: SampleRequest[] = [];
  for (const group of groups.values()) {
    const queryNames = new Map<string, { count: number; value: string }>();
    for (const entry of group.entries) {
      for (const param of entry.query) {
        if (API_KEY_QUERY.test(param.name)) continue;
        const known = queryNames.get(param.name) ?? { count: 0, value: param.value };
        known.count += 1;
        queryNames.set(param.name, known);
      }
    }
    const query: SampleParam[] = [...queryNames].map(([name, { count, value }]) => ({
      name,
      value,
      description: "",
      required: count === group.entries.length && group.entries.length > 1,
    }));
    const body =
      group.method === "GET" || group.method === "DELETE"
        ? null
        : group.entries.map(bodySample).reduce<SampleBody | null>((merged, next) => mergeBodies(merged, next), null);
    const responses: SampleResponse[] = [];
    for (const entry of group.entries) {
      const response = responseSample(entry);
      if (!response) continue;
      const known = responses.find((item) => item.status === response.status);
      if (known) known.samples = [...known.samples, ...response.samples].slice(0, MAX_SAMPLES);
      else responses.push(response);
    }
    responses.sort((left, right) => left.status - right.status);
    requests.push({
      name: nameOf(group.method, group.path),
      description: `Recorded ${group.entries.length} time${group.entries.length === 1 ? "" : "s"} in browser traffic.`,
      tags: [],
      method: group.method,
      server: origin,
      path: group.path,
      pathParams: group.params.map((name) => ({ name, value: "", description: "", required: true })),
      query,
      headers: [],
      body,
      responses,
    });
  }
  const pages = asList(log.pages);
  const title = text(asMap(pages[0])?.title);
  return collectionDocument({
    title: `${new URL(origin).hostname} API (recorded)`,
    description: title && !/^https?:\/\//.test(title) ? `Recorded from browser traffic on ${title}.` : "Recorded from browser traffic.",
    requests,
    auth,
    examples: false,
  });
}
