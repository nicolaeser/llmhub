import type { JsonMap } from "@/types/gateway";
import type { McpBoundTool, McpInstanceRef, McpToolSpec } from "@/types/mcp";

export const MCP_INSTANCE_ARG = "instance";

export const MCP_INSTANCE_ARG_FALLBACK = "mcp_instance";

type Choice = Pick<McpInstanceRef, "slug" | "name">;

export type InstancePick<T extends Choice> = { ok: true; instance: T; args: JsonMap } | { ok: false; message: string };

function asMap(value: unknown): JsonMap | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

function propertiesOf(schema: JsonMap): JsonMap {
  return asMap(schema.properties) ?? {};
}

export function instanceArgName(schema: JsonMap): string {
  const properties = propertiesOf(schema);
  if (!Object.hasOwn(properties, MCP_INSTANCE_ARG)) return MCP_INSTANCE_ARG;
  return Object.hasOwn(properties, MCP_INSTANCE_ARG_FALLBACK) ? `${MCP_INSTANCE_ARG_FALLBACK}_${MCP_INSTANCE_ARG}` : MCP_INSTANCE_ARG_FALLBACK;
}

function choiceLabel(choice: Choice): string {
  return choice.name && choice.name !== choice.slug ? `${choice.slug} — ${choice.name}` : choice.slug;
}

export function instanceArgDescription(choices: readonly Choice[]): string {
  return `Which instance of this MCP server to run the tool on. One of: ${choices.map(choiceLabel).join("; ")}.`;
}

export function withInstanceArg(schema: JsonMap, name: string, choices: readonly Choice[]): JsonMap {
  const required = Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === "string" && item !== name)
    : [];
  return {
    ...schema,
    type: "object",
    properties: {
      [name]: { type: "string", enum: choices.map((choice) => choice.slug), description: instanceArgDescription(choices) },
      ...propertiesOf(schema),
    },
    required: [name, ...required],
  };
}

export function withoutInstanceArg(schema: JsonMap, name: string): JsonMap {
  const properties = { ...propertiesOf(schema) };
  delete properties[name];
  const required = Array.isArray(schema.required) ? schema.required.filter((item) => item !== name) : undefined;
  return { ...schema, properties, ...(required ? { required } : {}) };
}

export function instanceTool(tool: McpToolSpec, choices: readonly Choice[]): { tool: McpToolSpec; instanceArg?: string } {
  if (choices.length < 2) return { tool };
  const instanceArg = instanceArgName(tool.inputSchema);
  return { tool: { ...tool, inputSchema: withInstanceArg(tool.inputSchema, instanceArg, choices) }, instanceArg };
}

export function instanceBoundTools(tools: readonly McpBoundTool[], choicesOf: (serverId: string) => readonly Choice[]): McpBoundTool[] {
  return tools.map((bound) => ({ ...bound, ...instanceTool(bound.tool, choicesOf(bound.serverId)) }));
}

export function upstreamTool(bound: McpBoundTool): McpToolSpec {
  return bound.instanceArg ? { ...bound.tool, inputSchema: withoutInstanceArg(bound.tool.inputSchema, bound.instanceArg) } : bound.tool;
}

function missingMessage(name: string, choices: readonly Choice[], given: string): string {
  const list = choices.map(choiceLabel).join("; ");
  const head = given ? `Unknown instance "${given.slice(0, 64)}".` : `The "${name}" argument is required.`;
  return `${head} Pass "${name}" as one of: ${list}.`;
}

export function pickInstance<T extends Choice>(choices: readonly T[], args: JsonMap, name: string | undefined): InstancePick<T> {
  if (!name) {
    const only = choices.length === 1 ? choices[0] : undefined;
    if (only) return { ok: true, instance: only, args };
    return { ok: false, message: `This MCP server now has several instances. Reload the tool list and pass "${MCP_INSTANCE_ARG}".` };
  }
  const rest: JsonMap = { ...args };
  const raw = rest[name];
  delete rest[name];
  const given = typeof raw === "string" ? raw.trim() : "";
  const instance = given ? choices.find((choice) => choice.slug === given) : undefined;
  if (!instance) return { ok: false, message: missingMessage(name, choices, given) };
  return { ok: true, instance, args: rest };
}
