import type { HostedParamLocation, HostedQueryStyle, HostedVerification, HostedVerificationStatus } from "@/types/mcp";
import type { McpHostedToolView, McpVerifySummary } from "@/types/mcp-verify";

export type ParamRow = {
  arg: string;
  name: string;
  location: HostedParamLocation | "body";
  style: HostedQueryStyle | null;
  explode: boolean | null;
  required: boolean;
  type: string;
  description: string;
};

const PATH_PARAM = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;

const LOCATION_ORDER: ParamRow["location"][] = ["path", "query", "header", "cookie", "body"];

function asMap(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function typeOf(schema: Record<string, unknown> | null): string {
  const type = schema?.type;
  if (Array.isArray(type)) return type.filter((item) => item !== "null").join(" | ");
  if (typeof type === "string") {
    const items = asMap(schema?.items);
    return type === "array" && typeof items?.type === "string" ? `${items.type}[]` : type;
  }
  if (Array.isArray(schema?.enum)) return "enum";
  if (schema?.oneOf || schema?.anyOf) return "union";
  return "";
}

export function paramRows(tool: McpHostedToolView): ParamRow[] {
  const properties = asMap(tool.inputSchema.properties) ?? {};
  const required = new Set(tool.required);
  const mapped = new Map((tool.params ?? []).map((param) => [param.arg, param]));
  const pathOrder = [...tool.path.matchAll(PATH_PARAM)].map((match) => match[1]!);
  const inPath = new Set(pathOrder);
  const inQuery = new Set(tool.query);
  const bodyMethod = tool.method === "POST" || tool.method === "PUT" || tool.method === "PATCH";
  const rows = Object.keys(properties).map((arg): ParamRow => {
    const schema = asMap(properties[arg]);
    const param = mapped.get(arg);
    const location: ParamRow["location"] = param?.in ?? (inPath.has(arg) ? "path" : inQuery.has(arg) || !bodyMethod ? "query" : "body");
    const wire = location === "body" ? (tool.body?.fields?.[arg] ?? arg) : (param?.name ?? arg);
    return {
      arg,
      name: wire,
      location,
      style: location === "query" ? (param?.style ?? null) : null,
      explode: location === "query" && param?.explode !== undefined ? param.explode : null,
      required: required.has(arg),
      type: typeOf(schema),
      description: typeof schema?.description === "string" ? schema.description : "",
    };
  });
  const rank = (row: ParamRow) => [
    LOCATION_ORDER.indexOf(row.location),
    row.location === "path" ? pathOrder.indexOf(row.arg) : 0,
    row.required ? 0 : 1,
  ];
  return rows
    .map((row, index) => ({ row, key: [...rank(row), index] }))
    .sort((a, b) => compareAt(a.key, b.key))
    .map(({ row }) => row);
}

function compareAt(a: number[], b: number[]): number {
  const at = a.findIndex((value, index) => value !== b[index]);
  return at < 0 ? 0 : a[at]! - b[at]!;
}

export function verificationColor(status: HostedVerificationStatus): "success" | "danger" | "default" {
  if (status === "passed") return "success";
  if (status === "failed") return "danger";
  return "default";
}

export function verificationCounts(verification: Record<string, HostedVerification> | undefined): Record<HostedVerificationStatus, number> {
  const counts: Record<HostedVerificationStatus, number> = { passed: 0, failed: 0, untested: 0 };
  for (const entry of Object.values(verification ?? {})) counts[entry.status] += 1;
  return counts;
}

export function exampleText(example: Record<string, unknown>): string {
  return JSON.stringify(example, null, 2);
}

export function summaryTone(summary: McpVerifySummary): "success" | "warning" | "danger" {
  if (summary.failed) return "danger";
  if (summary.passed && !summary.capped) return "success";
  return "warning";
}

export function openApiHref(serverId: string, format: "json" | "yaml"): string {
  return `/internal-api/mcp/servers/${encodeURIComponent(serverId)}/openapi?format=${format}`;
}
