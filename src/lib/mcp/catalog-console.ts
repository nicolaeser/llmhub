import "server-only";
import db from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { saveMcpInstallation, saveMcpPermissions } from "@/lib/mcp/catalog";
import { requireMcpManager } from "@/lib/mcp/scope";
import { parse, secretRequired } from "@/lib/mcp/server-input";
import { presentMcpServer } from "@/lib/mcp/servers";
import { testInstallation } from "@/lib/mcp/server-probe";
import { credentialFallbackOf, credentialModeOf, installableMode } from "@/lib/mcp/toolset";
import { forgetUpstream } from "@/lib/mcp/upstream";
import { mcpCredentialModeSchema, mcpTemplateSchema } from "@/schemas/mcp";
import type { McpCredentialFallback, McpCredentialMode, McpCredentialModeChange } from "@/types/mcp";

export async function saveServerPermissions(input: unknown) {
  const saved = await saveMcpPermissions(input);
  return presentMcpServer(saved.serverId);
}

function usesSharedSecret(mode: McpCredentialMode, fallback: McpCredentialFallback): boolean {
  return mode === "shared" || (mode === "person" && fallback === "shared");
}

export async function changeCredentialMode(raw: unknown) {
  const session = await requireMcpManager();
  const input = parse(mcpCredentialModeSchema, raw);
  const credentialMode = input.credentialMode;
  const credentialFallback: McpCredentialFallback = credentialMode === "person" ? input.credentialFallback : "none";
  const before = await db.transaction(async (tx) => {
    const row = await tx.orm.public.McpServer.where({ id: input.id })
      .select("id", "kind", "authType", "authSecret", "oauthGrant", "credentialMode", "credentialFallback")
      .first();
    if (!row) throw new Error("NOT_FOUND");
    if ((row.kind === "media" || row.kind === "knowledge") && credentialMode !== "shared") throw new Error("VALIDATION");
    if (usesSharedSecret(credentialMode, credentialFallback) && secretRequired(row) && !row.authSecret) {
      throw new Error("MCP_SECRET_REQUIRED");
    }
    const changed = await tx.orm.public.McpServer.where({ id: row.id }).updateAndCount({
      credentialMode,
      credentialFallback,
      template: installableMode(credentialMode, credentialFallback),
    });
    if (!changed) throw new Error("NOT_FOUND");
    return row;
  });
  const previous: Omit<McpCredentialModeChange, "id"> = {
    credentialMode: credentialModeOf(before),
    credentialFallback: credentialModeOf(before) === "person" ? credentialFallbackOf(before.credentialFallback) : "none",
  };
  if (previous.credentialMode !== credentialMode || previous.credentialFallback !== credentialFallback) {
    forgetUpstream(before.id);
    await writeAudit({
      actor: session.user.id,
      action: "mcp_server.credential_mode",
      objectType: "mcp_server",
      objectId: before.id,
      before: previous,
      after: { credentialMode, credentialFallback },
    });
  }
  return presentMcpServer(before.id);
}

function modeForTemplate(
  template: boolean,
  current: { credentialMode: McpCredentialMode; credentialFallback: McpCredentialFallback },
): Omit<McpCredentialModeChange, "id"> {
  if (template) {
    return installableMode(current.credentialMode, current.credentialFallback)
      ? current
      : { credentialMode: "company", credentialFallback: "none" };
  }
  if (current.credentialMode === "company") return { credentialMode: "shared", credentialFallback: "none" };
  if (current.credentialMode === "person" && current.credentialFallback === "company") {
    return { credentialMode: "person", credentialFallback: "none" };
  }
  return current;
}

export async function saveServerTemplate(raw: unknown) {
  await requireMcpManager();
  const input = parse(mcpTemplateSchema, raw);
  const row = await db.orm.public.McpServer.where({ id: input.id }).select("credentialMode", "credentialFallback", "kind").first();
  if (!row) throw new Error("NOT_FOUND");
  const credentialMode = credentialModeOf(row);
  const current = { credentialMode, credentialFallback: credentialMode === "person" ? credentialFallbackOf(row.credentialFallback) : "none" };
  return changeCredentialMode({ id: input.id, ...modeForTemplate(input.template, current) });
}

export async function saveServerInstallation(input: unknown) {
  const saved = await saveMcpInstallation(input);
  const test = await testInstallation(saved.serverId, saved.orgId);
  return { ...(await presentMcpServer(saved.serverId)), test };
}
