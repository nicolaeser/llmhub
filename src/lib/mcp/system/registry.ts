import "server-only";
import { z } from "zod";
import prisma from "@/lib/db/prisma";
import { companyOf } from "@/lib/auth/scope";
import { defineTool, toolAllowed, type SystemTool } from "@/lib/mcp/system/tool-kit";
import { MANAGE_TOOLS } from "@/lib/mcp/system/tools-manage";
import { MODEL_TOOLS } from "@/lib/mcp/system/tools-models";
import { PRICING_TOOLS } from "@/lib/mcp/system/tools-pricing";
import { READ_TOOLS } from "@/lib/mcp/system/tools-read";
import { STRUCTURE_TOOLS } from "@/lib/mcp/system/tools-structure";
import type { AuthenticatedSession } from "@/types/auth";

export const contextTool = defineTool({
  name: "hub_get_context",
  area: "hub",
  title: "Get access context",
  description: "Who this token acts as, whether the scope is the whole platform or one company, and which LLM Hub permissions the tools use right now.",
  input: z.strictObject({}),
  permissions: [],
  readOnly: true,
  idempotent: true,
  async run(_args, session) {
    const companyId = companyOf(session);
    const company = companyId
      ? await prisma.organization.findUnique({ where: { id: companyId }, select: { id: true, alias: true } })
      : null;
    const scope = company ? { kind: "company", id: company.id, alias: company.alias } : { kind: "platform" };
    const tools = systemToolsFor(session).map((tool) => tool.name);
    return {
      summary: `Acting as ${session.user.username} in ${company ? `company ${company.alias}` : "platform"} scope with ${tools.length} tools.`,
      data: {
        account: { id: session.user.id, username: session.user.username, email: session.user.email },
        scope,
        permissions: session.permissions,
        tools,
      },
    };
  },
});

export const SYSTEM_TOOLS: readonly SystemTool[] = [
  contextTool,
  ...READ_TOOLS,
  ...MANAGE_TOOLS,
  ...MODEL_TOOLS,
  ...PRICING_TOOLS,
  ...STRUCTURE_TOOLS,
];

export function systemToolsFor(session: AuthenticatedSession): SystemTool[] {
  return SYSTEM_TOOLS.filter((tool) => toolAllowed(tool, session));
}
