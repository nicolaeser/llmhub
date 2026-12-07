import "server-only";
import db from "@/lib/db/prisma";
import { saveMcpInstallation, saveMcpPermissions, setMcpTemplate } from "@/lib/mcp/catalog";
import { presentMcpServer } from "@/lib/mcp/servers";

export async function saveServerPermissions(input: unknown) {
  const saved = await saveMcpPermissions(input);
  return presentMcpServer(saved.serverId);
}

export async function saveServerTemplate(input: unknown) {
  const saved = await setMcpTemplate(input);
  const server = await db.orm.public.McpServer.where({ id: saved.serverId })
    .select("id", "template", "credentialMode", "credentialFallback")
    .first();
  if (server) {
    const nextMode = server.template
      ? server.credentialMode === "person" && server.credentialFallback === "company"
        ? "person"
        : "company"
      : server.credentialMode === "company"
        ? "shared"
        : server.credentialMode;
    if (nextMode !== server.credentialMode) {
      await db.orm.public.McpServer.where({ id: server.id }).updateAndCount({ credentialMode: nextMode });
    }
  }
  return presentMcpServer(saved.serverId);
}

export async function saveServerInstallation(input: unknown) {
  const saved = await saveMcpInstallation(input);
  return presentMcpServer(saved.serverId);
}
