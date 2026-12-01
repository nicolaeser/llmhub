import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";
import { toolSpecs } from "@/lib/mcp/client";
import { legacyGrant } from "@/lib/mcp/legacy-access";
import { classifyTools, toolActionsOf } from "@/lib/mcp/resolve";
import { textList } from "@/lib/utils/lists";

export async function adoptMcpAccessLevels(q: Queryable = db): Promise<number> {
  const rows = await q.orm.public.McpAssignment.where({ access: "" })
    .select("id", "mode", "blockedTools", "blockedActions")
    .include("role", (role) => role.select("allActions", "actions", "tools", "deniedTools"))
    .include("server", (server) => server.select("tools", "toolActions"))
    .all();
  let adopted = 0;
  for (const row of rows) {
    const tools = classifyTools(toolSpecs(row.server?.tools), toolActionsOf(row.server?.toolActions));
    const role = row.role
      ? {
          allActions: row.role.allActions,
          actions: textList(row.role.actions),
          tools: textList(row.role.tools),
          deniedTools: textList(row.role.deniedTools),
        }
      : null;
    const grant = legacyGrant(
      { mode: row.mode, blockedTools: textList(row.blockedTools), blockedActions: textList(row.blockedActions), role },
      tools,
    );
    if (!grant) {
      adopted += await q.orm.public.McpAssignment.where({ id: row.id, access: "" }).deleteAndCount();
      continue;
    }
    adopted += await q.orm.public.McpAssignment.where({ id: row.id, access: "" }).updateAndCount({
      access: grant.access,
      extraTools: grant.extraTools,
      blockedTools: grant.blockedTools,
    });
  }
  return adopted;
}
