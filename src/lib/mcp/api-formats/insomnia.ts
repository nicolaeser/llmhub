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
} from "@/lib/mcp/api-formats/requests";
import { asList, asMap, clip, text } from "@/lib/mcp/api-formats/shared";
import type { JsonMap } from "@/types/gateway";

const MAX_RESOURCES = 10_000;
const MAX_DEPTH = 12;

export function isInsomniaV4(value: unknown): value is JsonMap {
  const root = asMap(value);
  return Boolean(root && root._type === "export" && Number(root.__export_format) >= 3 && Array.isArray(root.resources));
}

export function isInsomniaV5(value: unknown): value is JsonMap {
  const root = asMap(value);
  return Boolean(root && /^collection\.insomnia\.rest\/5/.test(text(root.type)) && Array.isArray(root.collection));
}

function pairs(value: unknown): SampleParam[] {
  return asList(value).flatMap((entry) => {
    const map = asMap(entry);
    const name = text(map?.name);
    if (!map || !name) return [];
    const note = text(map.description);
    return [{ name, value: text(map.value), description: note, required: map.disabled !== true && requiredHint(note) }];
  });
}

function authOf(value: unknown): SampleAuth | null | undefined {
  const auth = asMap(value);
  if (!auth || auth.disabled === true) return undefined;
  const type = text(auth.type).toLowerCase();
  if (type === "none") return null;
  if (type === "bearer") return { type: "bearer" };
  if (type === "basic") return { type: "basic" };
  if (type === "oauth2" || type === "oauth1") return { type: "oauth2" };
  if (type === "apikey") {
    const name = text(auth.key) || "X-API-Key";
    return { type: "apikey", name, in: text(auth.addTo) === "queryParams" ? "query" : "header" };
  }
  return undefined;
}

function bodyOf(value: unknown): SampleBody | null {
  const body = asMap(value);
  if (!body) return null;
  const mimeType = text(body.mimeType).toLowerCase();
  if (mimeType === "multipart/form-data" || mimeType === "application/x-www-form-urlencoded") {
    const fields: SampleField[] = asList(body.params).flatMap((entry) => {
      const map = asMap(entry);
      const name = text(map?.name);
      if (!map || !name) return [];
      const note = text(map.description);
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
    return { kind: mimeType === "multipart/form-data" ? "multipart" : "form", fields };
  }
  if (mimeType === "application/graphql") {
    const parsed = asMap(parse(text(body.text)));
    const query = text(parsed?.query);
    return query ? { kind: "graphql", query, variables: parsed?.variables ? [parsed.variables] : [] } : null;
  }
  return bodyFromText(mimeType, typeof body.text === "string" ? body.text : "");
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function requestOf(
  entry: JsonMap,
  variables: Map<string, string>,
  tags: string[],
  inherited: SampleAuth | null | undefined,
): SampleRequest | null {
  const split = splitTemplateUrl(text(entry.url), variables);
  if (!split) return null;
  const headers = pairs(entry.headers);
  const query = [
    ...pairs(entry.parameters),
    ...split.query.filter((param) => !pairs(entry.parameters).some((known) => known.name === param.name)),
  ];
  const pathValues = new Map(pairs(entry.pathParameters).map((param) => [param.name, param]));
  const explicit = authOf(entry.authentication);
  const auth = explicit !== undefined ? explicit : inherited !== undefined ? inherited : (headerAuth(headers) ?? queryAuth(query) ?? undefined);
  return {
    name: text(entry.name),
    description: clip(text(entry.description), 4_000),
    tags,
    method: text(entry.method) || "GET",
    server: split.server,
    path: split.path,
    pathParams: split.pathParams.map((name) => pathValues.get(name) ?? { name, value: "", description: "", required: true }),
    query,
    headers,
    body: bodyOf(entry.body),
    auth,
    responses: [],
  };
}

export function insomniaV4ToOpenApi(root: JsonMap): JsonMap | null {
  const resources = asList(root.resources)
    .slice(0, MAX_RESOURCES)
    .flatMap((entry) => (asMap(entry) ? [entry as JsonMap] : []));
  const byId = new Map(resources.map((resource) => [text(resource._id), resource]));
  const variables = new Map<string, string>();
  for (const resource of resources) {
    if (resource._type !== "environment") continue;
    for (const [key, value] of variablesOf(resource.data)) if (!variables.has(key)) variables.set(key, value);
  }
  const workspace = resources.find((resource) => resource._type === "workspace");
  const groupsOf = (resource: JsonMap): JsonMap[] => {
    const chain: JsonMap[] = [];
    let parent = byId.get(text(resource.parentId));
    for (let depth = 0; parent && parent._type === "request_group" && depth < MAX_DEPTH; depth += 1) {
      chain.unshift(parent);
      parent = byId.get(text(parent.parentId));
    }
    return chain;
  };
  const requests: SampleRequest[] = [];
  for (const resource of resources) {
    if (resource._type !== "request") continue;
    const groups = groupsOf(resource);
    for (const group of groups) for (const [key, value] of variablesOf(group.environment)) if (!variables.has(key)) variables.set(key, value);
    const inherited = groups.reduceRight<SampleAuth | null | undefined>(
      (found, group) => (found !== undefined ? found : authOf(group.authentication)),
      undefined,
    );
    const names = groups.map((group) => text(group.name)).filter(Boolean);
    const request = requestOf(resource, variables, names.length ? [names.join(" / ")] : [], inherited);
    if (request) requests.push(request);
  }
  return collectionDocument({
    title: text(workspace?.name) || "Insomnia collection",
    description: text(workspace?.description),
    requests,
    auth: null,
  });
}

export function insomniaV5ToOpenApi(root: JsonMap): JsonMap | null {
  const variables = variablesOf(asMap(root.environments)?.data);
  const requests: SampleRequest[] = [];
  const visit = (entries: unknown, tags: string[], auth: SampleAuth | null | undefined, depth: number) => {
    if (depth > MAX_DEPTH) return;
    for (const raw of asList(entries)) {
      const entry = asMap(raw);
      if (!entry || requests.length >= MAX_RESOURCES) continue;
      if (Array.isArray(entry.children)) {
        const own = authOf(entry.authentication);
        for (const [key, value] of variablesOf(asMap(entry.environment) ?? entry.environment))
          if (!variables.has(key)) variables.set(key, value);
        const name = text(entry.name);
        visit(entry.children, name ? [...tags, name] : tags, own !== undefined ? own : auth, depth + 1);
        continue;
      }
      if (!text(entry.url)) continue;
      const request = requestOf(
        { ...entry, description: text(asMap(entry.meta)?.description) || text(entry.description) },
        variables,
        tags.length ? [tags.join(" / ")] : [],
        auth,
      );
      if (request) requests.push(request);
    }
  };
  visit(root.collection, [], undefined, 0);
  return collectionDocument({
    title: text(root.name) || "Insomnia collection",
    description: text(asMap(root.meta)?.description),
    requests,
    auth: null,
  });
}
