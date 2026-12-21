import { argName, clip, documentOf, snakeName, uniqueName, type OperationDraft } from "@/lib/mcp/api-formats/shared";
import { childrenNamed, descendantsNamed, parseXml, type XmlNode } from "@/lib/mcp/api-formats/xml";
import type { JsonMap } from "@/types/gateway";

const MAX_PROPERTIES = 150;
const MAX_BASE_DEPTH = 8;
const SCHEMA_DEPTH = 3;
const EDM: Record<string, JsonMap> = {
  "Edm.String": { type: "string" },
  "Edm.Boolean": { type: "boolean" },
  "Edm.Byte": { type: "integer" },
  "Edm.SByte": { type: "integer" },
  "Edm.Int16": { type: "integer" },
  "Edm.Int32": { type: "integer" },
  "Edm.Int64": { type: "integer" },
  "Edm.Decimal": { type: "number" },
  "Edm.Double": { type: "number" },
  "Edm.Single": { type: "number" },
  "Edm.Guid": { type: "string", format: "uuid" },
  "Edm.DateTimeOffset": { type: "string", format: "date-time" },
  "Edm.DateTime": { type: "string", format: "date-time" },
  "Edm.Date": { type: "string", format: "date" },
  "Edm.TimeOfDay": { type: "string", format: "time" },
  "Edm.Time": { type: "string" },
  "Edm.Duration": { type: "string", format: "duration" },
  "Edm.Binary": { type: "string", format: "byte" },
  "Edm.Stream": { type: "string", format: "binary" },
};
const UNQUOTED = new Set([
  "Edm.Byte",
  "Edm.SByte",
  "Edm.Int16",
  "Edm.Int32",
  "Edm.Int64",
  "Edm.Decimal",
  "Edm.Double",
  "Edm.Single",
  "Edm.Boolean",
  "Edm.Guid",
  "Edm.Date",
  "Edm.DateTimeOffset",
  "Edm.TimeOfDay",
  "Edm.Duration",
]);

type Property = { name: string; type: string; nullable: boolean; description: string };

type StructType = { name: string; base: string; keys: string[]; properties: Property[]; navigation: string[]; description: string };

type Callable = { name: string; bound: boolean; parameters: Property[]; returns: string; description: string };

type Model = {
  structs: Map<string, StructType>;
  enums: Map<string, string[]>;
  functions: Map<string, Callable>;
  actions: Map<string, Callable>;
  version: string;
};

function withoutProlog(source: string): string {
  let rest = source.trimStart();
  if (rest.startsWith("<?xml")) {
    const end = rest.indexOf("?>");
    if (end < 0) return "";
    rest = rest.slice(end + 2).trimStart();
  }
  while (rest.startsWith("<!--")) {
    const end = rest.indexOf("-->", 4);
    if (end < 0) return "";
    rest = rest.slice(end + 3).trimStart();
  }
  return rest;
}

export function looksLikeCsdl(source: string): boolean {
  return /^<(?:[A-Za-z]+:)?Edmx\b/.test(withoutProlog(source.slice(0, 4_000)));
}

function attribute(node: XmlNode, name: string): string {
  return (node.attributes.get(name) ?? "").trim();
}

function descriptionOf(node: XmlNode): string {
  for (const annotation of childrenNamed(node, "Annotation")) {
    const term = attribute(annotation, "Term");
    if (/(?:^|\.)(?:Description|LongDescription)$/.test(term)) {
      const value = attribute(annotation, "String");
      if (value) return value;
    }
  }
  return attribute(node, "Description") || attribute(node, "label") || attribute(node, "quickinfo");
}

function propertiesOf(node: XmlNode, element: string): Property[] {
  return childrenNamed(node, element)
    .slice(0, MAX_PROPERTIES)
    .flatMap((child) => {
      const name = attribute(child, "Name");
      const type = attribute(child, "Type");
      return name && type ? [{ name, type, nullable: attribute(child, "Nullable") !== "false", description: descriptionOf(child) }] : [];
    });
}

function modelOf(root: XmlNode): Model {
  const model: Model = { structs: new Map(), enums: new Map(), functions: new Map(), actions: new Map(), version: attribute(root, "Version") };
  for (const schema of descendantsNamed(root, "Schema")) {
    const prefixes = [attribute(schema, "Namespace"), attribute(schema, "Alias")].filter(Boolean);
    const register = <T>(map: Map<string, T>, name: string, value: T) => {
      map.set(name, value);
      for (const prefix of prefixes) map.set(`${prefix}.${name}`, value);
    };
    for (const kind of ["EntityType", "ComplexType"]) {
      for (const node of childrenNamed(schema, kind)) {
        const name = attribute(node, "Name");
        if (!name) continue;
        const key = childrenNamed(node, "Key").flatMap((entry) =>
          childrenNamed(entry, "PropertyRef")
            .map((ref) => attribute(ref, "Name"))
            .filter(Boolean),
        );
        register(model.structs, name, {
          name,
          base: attribute(node, "BaseType"),
          keys: key,
          properties: propertiesOf(node, "Property"),
          navigation: childrenNamed(node, "NavigationProperty")
            .map((nav) => attribute(nav, "Name"))
            .filter(Boolean),
          description: descriptionOf(node),
        });
      }
    }
    for (const node of childrenNamed(schema, "EnumType")) {
      const name = attribute(node, "Name");
      if (name)
        register(
          model.enums,
          name,
          childrenNamed(node, "Member")
            .map((member) => attribute(member, "Name"))
            .filter(Boolean),
        );
    }
    for (const [kind, map] of [
      ["Function", model.functions],
      ["Action", model.actions],
    ] as const) {
      for (const node of childrenNamed(schema, kind)) {
        const name = attribute(node, "Name");
        if (!name) continue;
        const bound = attribute(node, "IsBound") === "true";
        const existing = map.get(name);
        if (existing && !existing.bound) continue;
        const returns = childrenNamed(node, "ReturnType")[0];
        register(map, name, {
          name,
          bound,
          parameters: propertiesOf(node, "Parameter"),
          returns: returns ? attribute(returns, "Type") : "",
          description: descriptionOf(node),
        });
      }
    }
  }
  return model;
}

function structOf(model: Model, name: string): StructType | null {
  return model.structs.get(name) ?? null;
}

function allProperties(model: Model, struct: StructType): { keys: string[]; properties: Property[]; navigation: string[] } {
  const keys: string[] = [];
  const properties: Property[] = [];
  const navigation: string[] = [];
  let current: StructType | null = struct;
  for (let depth = 0; current && depth < MAX_BASE_DEPTH; depth += 1) {
    if (!keys.length) keys.push(...current.keys);
    for (const property of current.properties) if (!properties.some((known) => known.name === property.name)) properties.push(property);
    navigation.push(...current.navigation);
    current = current.base ? structOf(model, current.base) : null;
  }
  return { keys, properties: properties.slice(0, MAX_PROPERTIES), navigation };
}

function collectionInner(type: string): string | null {
  const match = /^Collection\((.+)\)$/.exec(type);
  return match ? match[1]! : null;
}

function typeSchema(model: Model, type: string, depth: number): JsonMap {
  const inner = collectionInner(type);
  if (inner) return { type: "array", items: typeSchema(model, inner, depth) };
  const edm = EDM[type];
  if (edm) return { ...edm };
  if (type.startsWith("Edm.Geo")) return { type: "object" };
  const values = model.enums.get(type);
  if (values) return { type: "string", enum: values.slice(0, 100) };
  const struct = structOf(model, type);
  if (!struct) return {};
  if (depth <= 0) return { type: "object" };
  return entitySchema(model, struct, depth - 1, false);
}

function entitySchema(model: Model, struct: StructType, depth: number, forCreate: boolean): JsonMap {
  const { keys, properties } = allProperties(model, struct);
  const out: JsonMap = {};
  const required: string[] = [];
  for (const property of properties) {
    const schema = typeSchema(model, property.type, depth);
    if (property.description) schema.description = clip(property.description, 300);
    out[property.name] = schema;
    if (forCreate && !property.nullable && !keys.includes(property.name)) required.push(property.name);
  }
  const schema: JsonMap = { type: "object", properties: out };
  if (required.length) schema.required = required;
  if (struct.description) schema.description = clip(struct.description, 500);
  return schema;
}

function literal(name: string, type: string): string {
  return UNQUOTED.has(type) ? `{${name}}` : `'{${name}}'`;
}

function keyPath(set: string, keys: Property[]): string {
  if (keys.length === 1) return `/${set}(${literal(argName(keys[0]!.name, "id"), keys[0]!.type)})`;
  return `/${set}(${keys.map((key) => `${key.name}=${literal(argName(key.name, "id"), key.type)}`).join(",")})`;
}

function pathParams(model: Model, keys: Property[]): JsonMap[] {
  return keys.map((key) => {
    const parameter: JsonMap = { name: argName(key.name, "id"), in: "path", required: true, schema: typeSchema(model, key.type, 0) };
    if (key.description) parameter.description = clip(key.description, 300);
    return parameter;
  });
}

function queryParam(name: string, schema: JsonMap, description: string): JsonMap {
  return { name, in: "query", required: false, schema, description };
}

function listParams(expandable: boolean): JsonMap[] {
  const params = [
    queryParam("$filter", { type: "string" }, "OData filter expression, for example Name eq 'x' and Price gt 10."),
    queryParam("$select", { type: "string" }, "Comma-separated properties to return."),
    queryParam("$orderby", { type: "string" }, "Sort order, for example Name desc."),
    queryParam("$top", { type: "integer", minimum: 0 }, "Maximum number of records to return."),
    queryParam("$skip", { type: "integer", minimum: 0 }, "Number of records to skip."),
    queryParam("$count", { type: "boolean" }, "Include the total count of matching records."),
  ];
  if (expandable) params.push(queryParam("$expand", { type: "string" }, "Comma-separated navigation properties to include."));
  return params;
}

function jsonContent(schema: JsonMap): JsonMap {
  return { "application/json": { schema } };
}

function serviceRoot(url: string | undefined): string {
  if (!url || !URL.canParse(url)) return "";
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  const path = parsed.pathname.replace(/\/\$metadata$/i, "").replace(/\/+$/, "");
  return `${parsed.origin}${path}`;
}

export function csdlToOpenApi(source: string, url?: string): JsonMap | null {
  const root = parseXml(source);
  if (!root || root.name !== "Edmx") return null;
  const model = modelOf(root);
  const container = descendantsNamed(root, "EntityContainer")[0];
  if (!container) return null;
  const taken = new Set<string>();
  const operations: OperationDraft[] = [];
  const tags: JsonMap[] = [];
  for (const set of childrenNamed(container, "EntitySet")) {
    const name = attribute(set, "Name");
    const struct = structOf(model, attribute(set, "EntityType"));
    if (!name || !struct || !/^[A-Za-z_][\w.-]*$/.test(name)) continue;
    const { keys, properties, navigation } = allProperties(model, struct);
    const keyProps = keys.map((key) => properties.find((property) => property.name === key)).filter((key): key is Property => Boolean(key));
    const entity = entitySchema(model, struct, SCHEMA_DEPTH, false);
    const singular = snakeName(struct.name) || snakeName(name);
    tags.push(struct.description ? { name, description: clip(struct.description, 500) } : { name });
    operations.push({
      method: "GET",
      path: `/${name}`,
      operation: {
        operationId: uniqueName(`list_${snakeName(name)}`, taken),
        summary: `List ${name}`,
        tags: [name],
        parameters: listParams(navigation.length > 0),
        responses: {
          "200": {
            description: `${name} records`,
            content: jsonContent({ type: "object", properties: { value: { type: "array", items: entity } } }),
          },
        },
        "x-llmhub-items": "/value",
        "x-llmhub-pagination": { kind: "link", next: "/@odata.nextLink" },
      },
    });
    operations.push({
      method: "POST",
      path: `/${name}`,
      operation: {
        operationId: uniqueName(`create_${singular}`, taken),
        summary: `Create a ${struct.name} in ${name}`,
        tags: [name],
        requestBody: { required: true, content: jsonContent(entitySchema(model, struct, SCHEMA_DEPTH, true)) },
        responses: { "201": { description: "Created", content: jsonContent(entity) } },
      },
    });
    if (!keyProps.length || keyProps.length !== keys.length) continue;
    const path = keyPath(name, keyProps);
    const params = pathParams(model, keyProps);
    operations.push({
      method: "GET",
      path,
      operation: {
        operationId: uniqueName(`get_${singular}`, taken),
        summary: `Get a ${struct.name} by key`,
        tags: [name],
        parameters: [
          ...params,
          queryParam("$select", { type: "string" }, "Comma-separated properties to return."),
          ...(navigation.length ? [queryParam("$expand", { type: "string" }, "Comma-separated navigation properties to include.")] : []),
        ],
        responses: { "200": { description: struct.name, content: jsonContent(entity) } },
      },
    });
    operations.push({
      method: "PATCH",
      path,
      operation: {
        operationId: uniqueName(`update_${singular}`, taken),
        summary: `Update a ${struct.name}`,
        tags: [name],
        parameters: params,
        requestBody: { required: true, content: jsonContent(entitySchema(model, struct, SCHEMA_DEPTH, false)) },
        responses: { "204": { description: "Updated" } },
      },
    });
    operations.push({
      method: "DELETE",
      path,
      operation: {
        operationId: uniqueName(`delete_${singular}`, taken),
        summary: `Delete a ${struct.name}`,
        tags: [name],
        parameters: params,
        responses: { "204": { description: "Deleted" } },
      },
    });
  }
  for (const singleton of childrenNamed(container, "Singleton")) {
    const name = attribute(singleton, "Name");
    const struct = structOf(model, attribute(singleton, "Type"));
    if (!name || !struct || !/^[A-Za-z_][\w.-]*$/.test(name)) continue;
    const entity = entitySchema(model, struct, SCHEMA_DEPTH, false);
    operations.push({
      method: "GET",
      path: `/${name}`,
      operation: {
        operationId: uniqueName(`get_${snakeName(name)}`, taken),
        summary: `Get ${name}`,
        tags: [name],
        responses: { "200": { description: name, content: jsonContent(entity) } },
      },
    });
    operations.push({
      method: "PATCH",
      path: `/${name}`,
      operation: {
        operationId: uniqueName(`update_${snakeName(name)}`, taken),
        summary: `Update ${name}`,
        tags: [name],
        requestBody: { required: true, content: jsonContent(entity) },
        responses: { "204": { description: "Updated" } },
      },
    });
  }
  for (const node of childrenNamed(container, "FunctionImport")) {
    const name = attribute(node, "Name");
    if (!name || !/^[A-Za-z_][\w]*$/.test(name)) continue;
    const callable = model.functions.get(attribute(node, "Function"));
    const legacy = !callable;
    const parameters = callable ? callable.parameters : propertiesOf(node, "Parameter");
    const returns = callable ? callable.returns : attribute(node, "ReturnType");
    const method = legacy && /post/i.test(attribute(node, "HttpMethod")) ? "POST" : "GET";
    const description = callable?.description || descriptionOf(node);
    const result = returns ? typeSchema(model, returns, SCHEMA_DEPTH) : {};
    const responses = {
      "200": {
        description: "Result",
        content: jsonContent(collectionInner(returns) ? { type: "object", properties: { value: result } } : result),
      },
    };
    const params = parameters.map((parameter) => {
      const entry: JsonMap = {
        name: legacy ? parameter.name : argName(parameter.name, "value"),
        in: legacy ? "query" : "path",
        required: legacy ? !parameter.nullable : true,
        schema: typeSchema(model, parameter.type, 1),
      };
      if (parameter.description) entry.description = clip(parameter.description, 300);
      return entry;
    });
    const path = legacy
      ? `/${name}`
      : `/${name}(${parameters.map((parameter) => `${parameter.name}=${literal(argName(parameter.name, "value"), parameter.type)}`).join(",")})`;
    const operation: JsonMap = {
      operationId: uniqueName(snakeName(name), taken),
      summary: clip(description.split("\n")[0] || `Call function ${name}`, 200),
      tags: ["Functions"],
      responses,
    };
    if (description) operation.description = clip(description, 2_000);
    if (params.length) operation.parameters = params;
    if (method === "GET") operation["x-llmhub-action"] = "read";
    if (collectionInner(returns)) operation["x-llmhub-items"] = "/value";
    operations.push({ method, path, operation });
  }
  for (const node of childrenNamed(container, "ActionImport")) {
    const name = attribute(node, "Name");
    const callable = model.actions.get(attribute(node, "Action"));
    if (!name || !callable || !/^[A-Za-z_][\w]*$/.test(name)) continue;
    const properties: JsonMap = {};
    const required: string[] = [];
    for (const parameter of callable.parameters) {
      const schema = typeSchema(model, parameter.type, SCHEMA_DEPTH);
      if (parameter.description) schema.description = clip(parameter.description, 300);
      properties[parameter.name] = schema;
      if (!parameter.nullable) required.push(parameter.name);
    }
    const body: JsonMap = { type: "object", properties };
    if (required.length) body.required = required;
    const operation: JsonMap = {
      operationId: uniqueName(snakeName(name), taken),
      summary: clip(callable.description.split("\n")[0] || `Call action ${name}`, 200),
      tags: ["Actions"],
      responses: {
        "200": {
          description: "Result",
          ...(callable.returns ? { content: jsonContent(typeSchema(model, callable.returns, SCHEMA_DEPTH)) } : {}),
        },
        "204": { description: "Done" },
      },
    };
    if (callable.parameters.length) operation.requestBody = { required: required.length > 0, content: jsonContent(body) };
    if (callable.description) operation.description = clip(callable.description, 2_000);
    operations.push({ method: "POST", path: `/${name}`, operation });
  }
  const service = serviceRoot(url);
  return documentOf({
    title: attribute(container, "Name") || "OData service",
    description: `Converted from OData${model.version ? ` ${model.version}` : ""} service metadata. Keys go in parentheses, list operations accept $filter, $select, $orderby, $top, and $skip.`,
    servers: service ? [service] : [],
    operations,
    tags,
    extensions: { "x-llmhub-format": "odata" },
  });
}
