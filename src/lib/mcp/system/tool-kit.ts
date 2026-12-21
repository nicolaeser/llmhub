import "server-only";
import { z } from "zod";
import { hasPerm } from "@/lib/auth/permissions";
import { companyOf } from "@/lib/auth/scope";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import type { JsonMap } from "@/types/gateway";
import type { SystemMcpArea } from "@/types/mcp";

export const MAX_PAGE_SIZE = 100;
export const DEFAULT_PAGE_SIZE = 25;

export type SystemToolOutput = { summary: string; data: JsonMap };

export type SystemTool<S extends z.ZodType = z.ZodType> = {
  name: string;
  area: SystemMcpArea | "hub";
  title: string;
  description: string;
  input: S;
  permissions: readonly Permission[];
  allowed?: (session: AuthenticatedSession) => boolean;
  platformOnly?: boolean;
  readOnly: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  run(args: z.output<S>, session: AuthenticatedSession): Promise<SystemToolOutput>;
};

export function defineTool<S extends z.ZodType>(tool: SystemTool<S>): SystemTool {
  return tool as unknown as SystemTool;
}

export function toolAllowed(tool: SystemTool, session: AuthenticatedSession): boolean {
  if (!tool.permissions.every((permission) => hasPerm(session.permissions, permission))) return false;
  if (tool.allowed && !tool.allowed(session)) return false;
  return !tool.platformOnly || !companyOf(session);
}

export const confirmField = z
  .literal(true, { error: "set confirm to true after the user has confirmed this change" })
  .describe("Must be true. Confirms that you intend this destructive change after checking the target with the user.");

export const pageFields = {
  cursor: z
    .string()
    .regex(/^\d{1,7}$/)
    .optional()
    .describe("next_cursor from the previous page"),
  limit: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
};

export type PageArgs = { cursor?: string; limit: number };

export function paginate<T>(items: readonly T[], args: PageArgs): { items: T[]; total: number; next_cursor: string | null } {
  const offset = Number(args.cursor ?? 0);
  const end = offset + args.limit;
  return {
    items: items.slice(offset, end),
    total: items.length,
    next_cursor: end < items.length ? String(end) : null,
  };
}

export function idField(what: string) {
  return z.string().trim().min(1).max(64).describe(`${what} id`);
}

export function inputSchemaOf(schema: z.ZodType): JsonMap {
  const json: JsonMap = { type: "object", ...(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as JsonMap) };
  delete json.$schema;
  return json;
}

export function listSummary(what: string, page: { items: unknown[]; total: number; next_cursor: string | null }): string {
  const more = page.next_cursor ? `, more with cursor ${page.next_cursor}` : "";
  return `${page.items.length} of ${page.total} ${what}${more}.`;
}
