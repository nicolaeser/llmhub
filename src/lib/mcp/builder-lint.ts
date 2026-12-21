import { operationKeyOf, pathSkeleton, toolKey } from "@/lib/mcp/docs-inventory";
import type { JsonMap } from "@/types/gateway";
import type { HostedTool } from "@/types/mcp";
import type { McpJevCategory, McpJevIssue, McpJevSeverity, McpOperation } from "@/types/mcp-build";

const PATH_PARAM = /\{([^{}]+)\}/g;
const JSON_TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);
const AUTH_HEADERS = new Set(["authorization", "proxy-authorization", "x-api-key", "api-key", "apikey"]);
const SEVERITY_WEIGHT: Record<McpJevSeverity, number> = { blocker: 0.5, major: 0.25, minor: 0.05 };

export type LintContext = { basePath: string; serverBase: string };

function asMap(value: unknown): JsonMap | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

function issue(category: McpJevCategory, severity: McpJevSeverity, field: string, problem: string, fix: string): McpJevIssue {
  return { category, severity, field, problem, fix, evidence: "" };
}

function typesOf(schema: JsonMap): string[] {
  const type = schema.type;
  if (typeof type === "string") return [type];
  return Array.isArray(type) ? type.filter((entry): entry is string => typeof entry === "string") : [];
}

function enumMatches(value: unknown, types: string[]): boolean {
  if (!types.length) return true;
  if (value === null) return types.includes("null");
  if (typeof value === "number") return types.includes("number") || (types.includes("integer") && Number.isInteger(value));
  if (Array.isArray(value)) return types.includes("array");
  return types.includes(typeof value);
}

function schemaIssues(name: string, schema: JsonMap): McpJevIssue[] {
  const field = `inputSchema.properties.${name}`;
  const types = typesOf(schema);
  const found: McpJevIssue[] = [];
  const unknown = types.filter((type) => !JSON_TYPES.has(type));
  if (unknown.length) {
    found.push(
      issue(
        "param_type",
        "major",
        field,
        `Type ${unknown.join(", ")} is not a JSON Schema type.`,
        "Use string, number, integer, boolean, object, or array.",
      ),
    );
  }
  if ("enum" in schema) {
    const values = Array.isArray(schema.enum) ? schema.enum : null;
    if (!values || !values.length) {
      found.push(issue("param_type", "minor", field, "The enum lists no values.", "List the documented values or drop the enum."));
    } else if (!values.every((value) => enumMatches(value, types))) {
      found.push(issue("param_type", "minor", field, "Enum values do not match the declared type.", "Make the enum values match the type."));
    }
  }
  if (types.includes("array") && schema.items !== undefined && !asMap(schema.items)) {
    found.push(issue("param_type", "minor", field, "Array items are not a schema.", "Describe the array items as a schema object."));
  }
  return found;
}

function pathNames(path: string): string[] {
  return [...path.matchAll(PATH_PARAM)].map((match) => match[1]!);
}

function paramIssues(tool: HostedTool, properties: JsonMap): McpJevIssue[] {
  const found: McpJevIssue[] = [];
  const placeholders = new Set(pathNames(tool.path));
  const seen = new Set<string>();
  for (const [index, param] of (tool.params ?? []).entries()) {
    const field = `params[${index}]`;
    if (!(param.arg in properties)) {
      found.push(
        issue(
          "param_missing",
          "major",
          field,
          `Parameter ${param.name} maps argument ${param.arg}, which the input schema does not have.`,
          `Add ${param.arg} to inputSchema or drop the mapping.`,
        ),
      );
    }
    if (param.in === "path" && !placeholders.has(param.arg)) {
      found.push(
        issue(
          "param_location",
          "blocker",
          field,
          `Path parameter ${param.name} has no {${param.arg}} placeholder in the path.`,
          "Use the documented location, or put the placeholder in the path.",
        ),
      );
    }
    if (param.in !== "path" && placeholders.has(param.arg)) {
      found.push(
        issue(
          "param_location",
          "blocker",
          field,
          `Argument ${param.arg} is a path placeholder but is mapped to ${param.in}.`,
          "Map path placeholders with in: path.",
        ),
      );
    }
    const wire = `${param.in}:${param.in === "header" ? param.name.toLowerCase() : param.name}`;
    if (seen.has(wire)) {
      found.push(issue("param_location", "major", field, `${param.in} parameter ${param.name} is mapped twice.`, "Map each wire name once."));
    }
    seen.add(wire);
    if (param.in === "header" && AUTH_HEADERS.has(param.name.toLowerCase())) {
      found.push(
        issue(
          "auth_wrong",
          "major",
          field,
          `Header ${param.name} carries the credential, which the server login sends.`,
          "Drop the credential header; set the server authType instead.",
        ),
      );
    }
    if (param.style === "deepObject") {
      const schema = asMap(properties[param.arg]);
      if (schema && typesOf(schema).length && !typesOf(schema).includes("object")) {
        found.push(
          issue(
            "query_style",
            "minor",
            field,
            `deepObject style on ${param.name}, which is not an object.`,
            "Use deepObject only for object parameters.",
          ),
        );
      }
    }
  }
  return found;
}

function bodyIssues(tool: HostedTool, properties: JsonMap): McpJevIssue[] {
  const found: McpJevIssue[] = [];
  const body = tool.body;
  const mapped = new Set((tool.params ?? []).map((param) => param.arg));
  const placeholders = new Set(pathNames(tool.path));
  const bodyArgs = Object.keys(properties).filter((name) => !mapped.has(name) && !placeholders.has(name) && !tool.query.includes(name));
  const readMethod = tool.method === "GET" || tool.method === "DELETE";
  if (readMethod && body) {
    found.push(
      issue(
        "body_encoding",
        "major",
        "body",
        `${tool.method} calls do not send a body, but a ${body.encoding} body is set.`,
        "Send these arguments as query parameters, or fix the method.",
      ),
    );
  }
  if (!body) return found;
  const files = body.files ?? [];
  if (files.length && body.encoding !== "multipart") {
    found.push(
      issue(
        "body_encoding",
        "blocker",
        "body.files",
        `File arguments need a multipart body, but the encoding is ${body.encoding}.`,
        "Use multipart/form-data for file uploads.",
      ),
    );
  }
  for (const name of files) {
    if (!(name in properties))
      found.push(
        issue("param_missing", "major", "body.files", `File argument ${name} is not in the input schema.`, `Add ${name} to inputSchema.`),
      );
  }
  if (body.root && !(body.root in properties)) {
    found.push(
      issue(
        "body_shape",
        "blocker",
        "body.root",
        `The body root argument ${body.root} is not in the input schema.`,
        `Add ${body.root} to inputSchema or drop root.`,
      ),
    );
  }
  if (body.root && bodyArgs.some((name) => name !== body.root)) {
    found.push(
      issue(
        "body_shape",
        "major",
        "body.root",
        `The whole body is ${body.root}, but other arguments would also go to the body.`,
        "Map the other arguments to path, query, or header, or drop root.",
      ),
    );
  }
  for (const name of Object.keys(body.fields ?? {})) {
    if (!(name in properties))
      found.push(
        issue(
          "body_shape",
          "major",
          "body.fields",
          `Body field mapping names unknown argument ${name}.`,
          `Add ${name} to inputSchema or drop the mapping.`,
        ),
      );
  }
  return found;
}

export function lintTool(tool: HostedTool, operation: Pick<McpOperation, "method" | "path"> | null, context: LintContext): McpJevIssue[] {
  const found: McpJevIssue[] = [];
  const schema = tool.inputSchema ?? {};
  const properties = asMap(schema.properties) ?? {};
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((name): name is string => typeof name === "string") : []);
  if (operation) {
    if (operation.method !== tool.method) {
      found.push(
        issue(
          "method_wrong",
          "blocker",
          "method",
          `The operation is ${operation.method} but the tool calls ${tool.method}.`,
          `Use ${operation.method}.`,
        ),
      );
    } else if (toolKey(tool, context.basePath, context.serverBase) !== operationKeyOf(operation, context.basePath, context.serverBase)) {
      const expected = pathSkeleton(operation.path);
      found.push(
        issue(
          "path_wrong",
          "major",
          "path",
          `The tool path ${tool.path} does not match the operation path ${operation.path}.`,
          `Use the documented path ${operation.path} (shape ${expected}).`,
        ),
      );
    }
  }
  for (const name of pathNames(tool.path)) {
    if (!(name in properties)) {
      found.push(
        issue(
          "param_missing",
          "blocker",
          `inputSchema.properties.${name}`,
          `Path placeholder {${name}} has no argument.`,
          `Add ${name} as a required string argument.`,
        ),
      );
    } else if (!required.has(name)) {
      found.push(
        issue("param_required", "major", "inputSchema.required", `Path argument ${name} is not required.`, `Mark ${name} as required.`),
      );
    }
  }
  for (const name of required) {
    if (!(name in properties)) {
      found.push(
        issue(
          "param_required",
          "major",
          "inputSchema.required",
          `Required argument ${name} is not defined.`,
          `Define ${name} or remove it from required.`,
        ),
      );
    }
  }
  for (const [name, value] of Object.entries(properties)) {
    const field = asMap(value);
    if (field) found.push(...schemaIssues(name, field));
  }
  found.push(...paramIssues(tool, properties), ...bodyIssues(tool, properties));
  if (!tool.description.trim()) {
    found.push(
      issue("description_poor", "minor", "description", "The tool has no description.", "Describe in one sentence what the call does."),
    );
  }
  return found;
}

export function blocking(issues: readonly McpJevIssue[]): boolean {
  return issues.some((entry) => entry.severity === "blocker" || entry.severity === "major");
}

export function hasBlocker(issues: readonly McpJevIssue[]): boolean {
  return issues.some((entry) => entry.severity === "blocker");
}

export function issueScore(issues: readonly McpJevIssue[]): number {
  const penalty = issues.reduce((sum, entry) => sum + SEVERITY_WEIGHT[entry.severity], 0);
  return Math.max(0, Math.round((1 - penalty) * 100) / 100);
}
