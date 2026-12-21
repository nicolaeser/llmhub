import { asList, asMap, clip, documentOf, originOf, snakeName, text, uniqueName, type OperationDraft } from "@/lib/mcp/api-formats/shared";
import type { JsonMap } from "@/types/gateway";

const MAX_TOKENS = 2_000_000;
const MAX_TYPES = 5_000;
const SELECTION_DEPTH = 2;
const MAX_SELECTED_FIELDS = 25;
const SCHEMA_DEPTH = 4;
const READ_PREFIX = /^(?:get|list|search|find|lookup|query|count|check|validate|verify)(?:[A-Z_]|$)/;
const DELETE_WORD = /^(?:delete|remove|destroy|purge|archive|drop)/i;
const SDL_START =
  /^\s*(?:#[^\n]*\n\s*)*(?:(?:"""[\s\S]*?"""|"(?:[^"\\\n]|\\.)*")\s*)?(?:schema\s*(?:@[^{]*)?\{|(?:extend\s+)?(?:type|input|enum|interface)\s+[_A-Za-z]\w*\s*(?:implements\s[^{]*|@[^{]*)?\{|union\s+[_A-Za-z]\w*\s*(?:@[^=]*)?=|scalar\s+[_A-Za-z]\w*(?:\s|@|$)|directive\s+@)/;
const SDL_SIGNAL = /\b(?:type|extend\s+type)\s+(?:Query|Mutation)\b|\bschema\s*\{/;
const BUILTIN_SCALARS: Record<string, JsonMap> = {
  ID: { type: "string" },
  String: { type: "string" },
  Int: { type: "integer" },
  Float: { type: "number" },
  Boolean: { type: "boolean" },
};

type TypeRef = { kind: "NON_NULL" | "LIST"; of: TypeRef } | { kind: "NAMED"; name: string };

type Arg = { name: string; description: string; type: TypeRef; hasDefault: boolean };

type Field = { name: string; description: string; args: Arg[]; type: TypeRef };

type GraphType = {
  kind: "OBJECT" | "INPUT_OBJECT" | "ENUM" | "SCALAR" | "INTERFACE" | "UNION";
  name: string;
  description: string;
  fields: Field[];
  values: string[];
  possible: string[];
};

type GraphSchema = { types: Map<string, GraphType>; query: string; mutation: string };

export function isIntrospection(value: unknown): boolean {
  const root = asMap(value);
  const schema = asMap(root?.__schema) ?? asMap(asMap(root?.data)?.__schema);
  return Boolean(schema && Array.isArray(schema.types));
}

export function looksLikeSdl(source: string): boolean {
  return SDL_START.test(source.slice(0, 4_000)) && SDL_SIGNAL.test(source);
}

function refOf(value: unknown, depth = 0): TypeRef | null {
  const map = asMap(value);
  if (!map || depth > 8) return null;
  const kind = text(map.kind);
  if (kind === "NON_NULL" || kind === "LIST") {
    const of = refOf(map.ofType, depth + 1);
    return of ? { kind, of } : null;
  }
  const name = text(map.name);
  return name ? { kind: "NAMED", name } : null;
}

function introspectionSchema(value: unknown): GraphSchema | null {
  const root = asMap(value);
  const schema = asMap(root?.__schema) ?? asMap(asMap(root?.data)?.__schema);
  if (!schema) return null;
  const types = new Map<string, GraphType>();
  for (const raw of asList(schema.types).slice(0, MAX_TYPES)) {
    const type = asMap(raw);
    const name = text(type?.name);
    const kind = text(type?.kind) as GraphType["kind"];
    if (!type || !name || name.startsWith("__")) continue;
    const fieldsOf = (list: unknown): Field[] =>
      asList(list).flatMap((entry) => {
        const field = asMap(entry);
        const ref = refOf(field?.type);
        if (!field || !ref || !text(field.name)) return [];
        const args = asList(field.args).flatMap((rawArg) => {
          const arg = asMap(rawArg);
          const argRef = refOf(arg?.type);
          return arg && argRef && text(arg.name)
            ? [
                {
                  name: text(arg.name),
                  description: text(arg.description),
                  type: argRef,
                  hasDefault: arg.defaultValue !== null && arg.defaultValue !== undefined,
                },
              ]
            : [];
        });
        return [{ name: text(field.name), description: text(field.description), args, type: ref }];
      });
    types.set(name, {
      kind,
      name,
      description: text(type.description),
      fields: kind === "INPUT_OBJECT" ? fieldsOf(type.inputFields) : fieldsOf(type.fields),
      values: asList(type.enumValues)
        .map((entry) => text(asMap(entry)?.name))
        .filter(Boolean),
      possible: asList(type.possibleTypes)
        .map((entry) => text(asMap(entry)?.name))
        .filter(Boolean),
    });
  }
  return {
    types,
    query: text(asMap(schema.queryType)?.name) || (types.has("Query") ? "Query" : ""),
    mutation: text(asMap(schema.mutationType)?.name) || (types.has("Mutation") ? "Mutation" : ""),
  };
}

type Token = { kind: "name" | "punct" | "string" | "number"; value: string };

function tokenize(source: string): Token[] | null {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    if (tokens.length > MAX_TOKENS) return null;
    const char = source[index]!;
    if (char === "#") {
      const end = source.indexOf("\n", index);
      index = end < 0 ? source.length : end + 1;
      continue;
    }
    if (/[\s,\uFEFF]/.test(char)) {
      index += 1;
      continue;
    }
    if (source.startsWith('"""', index)) {
      const end = source.indexOf('"""', index + 3);
      if (end < 0) return null;
      tokens.push({ kind: "string", value: source.slice(index + 3, end).trim() });
      index = end + 3;
      continue;
    }
    if (char === '"') {
      let end = index + 1;
      while (end < source.length && source[end] !== '"') {
        if (source[end] === "\\") end += 1;
        if (source[end] === "\n") return null;
        end += 1;
      }
      if (end >= source.length) return null;
      tokens.push({ kind: "string", value: source.slice(index + 1, end) });
      index = end + 1;
      continue;
    }
    if (source.startsWith("...", index)) {
      tokens.push({ kind: "punct", value: "..." });
      index += 3;
      continue;
    }
    if ("{}()[]!:=@|&$".includes(char)) {
      tokens.push({ kind: "punct", value: char });
      index += 1;
      continue;
    }
    const name = /^[_A-Za-z][_0-9A-Za-z]*/.exec(source.slice(index, index + 256));
    if (name) {
      tokens.push({ kind: "name", value: name[0] });
      index += name[0].length;
      continue;
    }
    const number = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(source.slice(index, index + 64));
    if (number) {
      tokens.push({ kind: "number", value: number[0] });
      index += number[0].length;
      continue;
    }
    return null;
  }
  return tokens;
}

class SdlParser {
  private at = 0;
  readonly types = new Map<string, GraphType>();
  query = "";
  mutation = "";

  constructor(private readonly tokens: Token[]) {}

  private peek(offset = 0): Token | undefined {
    return this.tokens[this.at + offset];
  }

  private take(): Token {
    const token = this.tokens[this.at];
    if (!token) throw new Error("eof");
    this.at += 1;
    return token;
  }

  private expect(value: string): void {
    const token = this.take();
    if (token.value !== value || (token.kind !== "punct" && token.kind !== "name")) throw new Error("unexpected");
  }

  private name(): string {
    const token = this.take();
    if (token.kind !== "name") throw new Error("name");
    return token.value;
  }

  private is(value: string): boolean {
    const token = this.peek();
    return Boolean(token && token.value === value && token.kind !== "string");
  }

  private description(): string {
    return this.peek()?.kind === "string" ? this.take().value : "";
  }

  private skipValue(depth = 0): void {
    if (depth > 32) throw new Error("depth");
    const token = this.take();
    if (token.value === "$" && token.kind === "punct") {
      this.name();
      return;
    }
    if (token.kind === "punct" && token.value === "[") {
      while (!this.is("]")) this.skipValue(depth + 1);
      this.take();
      return;
    }
    if (token.kind === "punct" && token.value === "{") {
      while (!this.is("}")) {
        this.name();
        this.expect(":");
        this.skipValue(depth + 1);
      }
      this.take();
      return;
    }
    if (token.kind === "punct") throw new Error("value");
  }

  private directives(): void {
    while (this.is("@")) {
      this.take();
      this.name();
      if (this.is("(")) {
        this.take();
        while (!this.is(")")) {
          this.name();
          this.expect(":");
          this.skipValue();
        }
        this.take();
      }
    }
  }

  private typeRef(depth = 0): TypeRef {
    if (depth > 8) throw new Error("depth");
    let ref: TypeRef;
    if (this.is("[")) {
      this.take();
      const of = this.typeRef(depth + 1);
      this.expect("]");
      ref = { kind: "LIST", of };
    } else ref = { kind: "NAMED", name: this.name() };
    if (this.is("!")) {
      this.take();
      return { kind: "NON_NULL", of: ref };
    }
    return ref;
  }

  private args(): Arg[] {
    if (!this.is("(")) return [];
    this.take();
    const args: Arg[] = [];
    while (!this.is(")")) {
      const description = this.description();
      const name = this.name();
      this.expect(":");
      const type = this.typeRef();
      let hasDefault = false;
      if (this.is("=")) {
        this.take();
        this.skipValue();
        hasDefault = true;
      }
      this.directives();
      args.push({ name, description, type, hasDefault });
    }
    this.take();
    return args;
  }

  private fields(): Field[] {
    if (!this.is("{")) return [];
    this.take();
    const fields: Field[] = [];
    while (!this.is("}")) {
      const description = this.description();
      const name = this.name();
      const args = this.args();
      this.expect(":");
      const type = this.typeRef();
      if (this.is("=")) {
        this.take();
        this.skipValue();
      }
      this.directives();
      fields.push({ name, description, args, type });
    }
    this.take();
    return fields;
  }

  private add(type: GraphType, extend: boolean): void {
    const known = this.types.get(type.name);
    if (known && extend) {
      known.fields.push(...type.fields);
      known.values.push(...type.values);
      known.possible.push(...type.possible);
      return;
    }
    if (known) {
      known.fields.push(...type.fields);
      known.description ||= type.description;
      return;
    }
    if (this.types.size >= MAX_TYPES) throw new Error("types");
    this.types.set(type.name, type);
  }

  parse(): void {
    while (this.peek()) {
      const description = this.description();
      let keyword = this.name();
      const extend = keyword === "extend";
      if (extend) keyword = this.name();
      if (keyword === "schema") {
        this.directives();
        this.expect("{");
        while (!this.is("}")) {
          const operation = this.name();
          this.expect(":");
          const name = this.name();
          if (operation === "query") this.query = name;
          if (operation === "mutation") this.mutation = name;
        }
        this.take();
        continue;
      }
      if (keyword === "directive") {
        this.expect("@");
        this.name();
        this.args();
        if (this.is("repeatable")) this.take();
        this.expect("on");
        if (this.is("|")) this.take();
        this.name();
        while (this.is("|")) {
          this.take();
          this.name();
        }
        continue;
      }
      const name = this.name();
      const base: GraphType = { kind: "OBJECT", name, description, fields: [], values: [], possible: [] };
      if (keyword === "type" || keyword === "interface" || keyword === "input") {
        if (this.is("implements")) {
          this.take();
          if (this.is("&")) this.take();
          this.name();
          while (this.is("&")) {
            this.take();
            this.name();
          }
        }
        this.directives();
        const kind = keyword === "type" ? "OBJECT" : keyword === "interface" ? "INTERFACE" : "INPUT_OBJECT";
        this.add({ ...base, kind, fields: this.fields() }, extend);
        continue;
      }
      if (keyword === "enum") {
        this.directives();
        const values: string[] = [];
        if (this.is("{")) {
          this.take();
          while (!this.is("}")) {
            this.description();
            values.push(this.name());
            this.directives();
          }
          this.take();
        }
        this.add({ ...base, kind: "ENUM", values }, extend);
        continue;
      }
      if (keyword === "union") {
        this.directives();
        const possible: string[] = [];
        if (this.is("=")) {
          this.take();
          if (this.is("|")) this.take();
          possible.push(this.name());
          while (this.is("|")) {
            this.take();
            possible.push(this.name());
          }
        }
        this.add({ ...base, kind: "UNION", possible }, extend);
        continue;
      }
      if (keyword === "scalar") {
        this.directives();
        this.add({ ...base, kind: "SCALAR" }, extend);
        continue;
      }
      throw new Error("keyword");
    }
  }
}

function sdlSchema(source: string): GraphSchema | null {
  const tokens = tokenize(source);
  if (!tokens?.length) return null;
  const parser = new SdlParser(tokens);
  try {
    parser.parse();
  } catch {
    return null;
  }
  const types = parser.types;
  return {
    types,
    query: parser.query || (types.has("Query") ? "Query" : ""),
    mutation: parser.mutation || (types.has("Mutation") ? "Mutation" : ""),
  };
}

function named(ref: TypeRef): string {
  return ref.kind === "NAMED" ? ref.name : named(ref.of);
}

function isList(ref: TypeRef): boolean {
  if (ref.kind === "NON_NULL") return isList(ref.of);
  return ref.kind === "LIST";
}

function printed(ref: TypeRef): string {
  if (ref.kind === "NAMED") return ref.name;
  if (ref.kind === "LIST") return `[${printed(ref.of)}]`;
  return `${printed(ref.of)}!`;
}

function leaf(schema: GraphSchema, name: string): boolean {
  const type = schema.types.get(name);
  return name in BUILTIN_SCALARS || !type || type.kind === "SCALAR" || type.kind === "ENUM";
}

function selection(schema: GraphSchema, name: string, depth: number, trail: ReadonlySet<string>): string {
  if (leaf(schema, name)) return "";
  const type = schema.types.get(name)!;
  if (type.kind === "UNION") {
    const parts = type.possible
      .slice(0, 10)
      .map((member) => {
        const inner = selection(schema, member, Math.max(0, depth - 1), new Set([...trail, name]));
        return inner ? `... on ${member} ${inner}` : "";
      })
      .filter(Boolean);
    return `{ __typename${parts.length ? ` ${parts.join(" ")}` : ""} }`;
  }
  const picked: string[] = [];
  for (const field of type.fields) {
    if (picked.length >= MAX_SELECTED_FIELDS) break;
    if (field.args.some((arg) => arg.type.kind === "NON_NULL" && !arg.hasDefault)) continue;
    const inner = named(field.type);
    if (leaf(schema, inner)) {
      picked.push(field.name);
      continue;
    }
    if (depth <= 0 || trail.has(inner)) continue;
    const nested = selection(schema, inner, depth - 1, new Set([...trail, inner]));
    if (nested) picked.push(`${field.name} ${nested}`);
  }
  return `{ ${picked.length ? picked.join(" ") : "__typename"} }`;
}

function jsonSchema(schema: GraphSchema, ref: TypeRef, depth: number, trail: ReadonlySet<string>): JsonMap {
  if (ref.kind === "NON_NULL") return jsonSchema(schema, ref.of, depth, trail);
  if (ref.kind !== "NAMED") return { type: "array", items: jsonSchema(schema, ref.of, depth, trail) };
  const builtin = BUILTIN_SCALARS[ref.name];
  if (builtin) return { ...builtin };
  const type = schema.types.get(ref.name);
  if (!type) return {};
  if (type.kind === "ENUM") return { type: "string", enum: type.values.slice(0, 100) };
  if (type.kind === "SCALAR") return type.description ? { description: clip(type.description, 300) } : { description: `${type.name} scalar` };
  if (depth <= 0 || trail.has(type.name)) return { type: "object" };
  if (type.kind === "UNION") return { type: "object", description: `One of ${type.possible.join(", ")}` };
  const properties: JsonMap = {};
  const required: string[] = [];
  for (const field of type.fields.slice(0, 100)) {
    const property = jsonSchema(schema, field.type, depth - 1, new Set([...trail, type.name]));
    if (field.description) property.description = clip(field.description, 300);
    properties[field.name] = property;
    if (type.kind === "INPUT_OBJECT" && field.type.kind === "NON_NULL") required.push(field.name);
  }
  const out: JsonMap = { type: "object", properties };
  if (required.length) out.required = required;
  return out;
}

function operationIdOf(field: Field, mutation: boolean): string {
  if (mutation || READ_PREFIX.test(field.name)) return field.name;
  return `${isList(field.type) ? "list" : "get"}_${snakeName(field.name)}`;
}

function operationOf(schema: GraphSchema, field: Field, mutation: boolean, taken: Set<string>): JsonMap {
  const variables = field.args.map((arg) => `$${arg.name}: ${printed(arg.type)}`);
  const callArgs = field.args.map((arg) => `${arg.name}: $${arg.name}`);
  const select = selection(schema, named(field.type), SELECTION_DEPTH, new Set([named(field.type)]));
  const keyword = mutation ? "mutation" : "query";
  const query = `${keyword} ${field.name}${variables.length ? `(${variables.join(", ")})` : ""} { ${field.name}${callArgs.length ? `(${callArgs.join(", ")})` : ""}${select ? ` ${select}` : ""} }`;
  const properties: JsonMap = {};
  const required: string[] = [];
  for (const arg of field.args) {
    const property = jsonSchema(schema, arg.type, SCHEMA_DEPTH, new Set());
    if (arg.description) property.description = clip(arg.description, 300);
    properties[arg.name] = property;
    if (arg.type.kind === "NON_NULL" && !arg.hasDefault) required.push(arg.name);
  }
  const body: JsonMap = { type: "object", properties };
  if (required.length) body.required = required;
  const result = jsonSchema(schema, field.type, 3, new Set());
  const action = mutation ? (DELETE_WORD.test(field.name) ? "delete" : "write") : "read";
  const operation: JsonMap = {
    operationId: uniqueName(operationIdOf(field, mutation), taken),
    summary: clip(field.description.split("\n")[0] || `${mutation ? "Mutation" : "Query"} ${field.name}`, 200),
    description: clip(`${field.description ? `${field.description}\n\n` : ""}GraphQL ${keyword} \`${field.name}\`.`, 4_000),
    tags: [mutation ? "Mutation" : "Query"],
    requestBody: { required: required.length > 0, content: { "application/json": { schema: body } } },
    responses: {
      "200": {
        description: "GraphQL response",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                data: { type: "object", properties: { [field.name]: result } },
                errors: { type: "array", items: { type: "object" } },
              },
            },
          },
        },
      },
    },
    "x-llmhub-body": { fixed: { query }, into: "variables" },
    "x-llmhub-action": action,
  };
  if (isList(field.type)) operation["x-llmhub-items"] = `/data/${field.name}`;
  return operation;
}

function endpointOf(url: string | undefined): { server: string; path: string } {
  if (!url || !URL.canParse(url)) return { server: "", path: "/graphql" };
  const parsed = new URL(url);
  const origin = originOf(url);
  if (!origin) return { server: "", path: "/graphql" };
  const path = parsed.pathname.replace(/\/+$/, "");
  if (/(?:^|\/)graphql$|\/gql$/i.test(path)) return { server: origin, path };
  return { server: origin, path: "/graphql" };
}

function schemaDocument(schema: GraphSchema, url: string | undefined, title: string): JsonMap | null {
  const { server, path } = endpointOf(url);
  const taken = new Set<string>();
  const operations: OperationDraft[] = [];
  for (const [root, mutation] of [
    [schema.query, false],
    [schema.mutation, true],
  ] as const) {
    const type = root ? schema.types.get(root) : undefined;
    if (!type) continue;
    for (const field of type.fields) {
      if (field.name.startsWith("__")) continue;
      operations.push({ method: "POST", path: `${path}#${field.name}`, operation: operationOf(schema, field, mutation, taken) });
    }
  }
  return documentOf({
    title,
    description: "Converted from a GraphQL schema. Every query and mutation field is one operation posted to the GraphQL endpoint.",
    servers: server ? [server] : [],
    operations,
    extensions: { "x-llmhub-format": "graphql" },
  });
}

export function introspectionToOpenApi(value: unknown, url?: string): JsonMap | null {
  const schema = introspectionSchema(value);
  return schema ? schemaDocument(schema, url, "GraphQL API") : null;
}

export function sdlToOpenApi(source: string, url?: string): JsonMap | null {
  const schema = sdlSchema(source);
  return schema && (schema.query || schema.mutation) ? schemaDocument(schema, url, "GraphQL API") : null;
}
