import "server-only";
import db from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { AuthError } from "@/lib/auth/errors";
import { requireActor } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { companyOf, inCompany } from "@/lib/auth/scope";
import { seal } from "@/lib/crypto";
import { toolSpecs } from "@/lib/mcp/client";
import { revokeAndForget } from "@/lib/mcp/oauth-revoke";
import { canConnectPersonalMcp, mcpAccess } from "@/lib/mcp/scope";
import { parse } from "@/lib/mcp/server-input";
import { probe, storeProbe } from "@/lib/mcp/server-probe";
import { loadRow, loadVisibleRow, scopedView } from "@/lib/mcp/server-view";
import { credentialModeOf, isStaticAuthType, serverRecord } from "@/lib/mcp/toolset";
import { forgetUpstreamCredential } from "@/lib/mcp/upstream";
import {
  authNameValid,
  authUsesName,
  installedAuthName,
  mcpMemberCredentialSchema,
  mcpMemberCredentialTargetSchema,
  mcpPersonalCredentialSchema,
  mcpServerIdSchema,
} from "@/schemas/mcp";
import type { McpServerRecord } from "@/types/mcp";

function assertPersonalServer(row: { credentialMode?: string; template?: boolean; kind?: string; enabled: boolean }): void {
  if (credentialModeOf(row) !== "person") throw new Error("MCP_PERSONAL_NOT_ALLOWED");
  if (!row.enabled) throw new Error("VALIDATION");
}

function sealedSecret(
  input: { authType: string; secret: string; clearSecret: boolean; enabled: boolean },
  previous: { authType: string; authSecret: string } | null,
): string {
  if (input.authType === "none") return "";
  let value = previous && previous.authType === input.authType ? previous.authSecret : "";
  if (input.secret.trim()) value = seal(input.secret.trim());
  else if (input.clearSecret) value = "";
  if (input.enabled && !value) throw new Error("MCP_SECRET_REQUIRED");
  return value;
}

function validatedHeader(authType: string, authHeader: string, server: { authType: string; authHeader: string }): string {
  const header = authUsesName(authType) ? authHeader : "";
  if (!authNameValid(authType, header || installedAuthName(authType, "", server))) {
    throw new Error("VALIDATION");
  }
  return header;
}

export async function savePersonalMcpCredential(raw: unknown) {
  const session = await requireActor();
  if (!canConnectPersonalMcp(session)) throw new AuthError("FORBIDDEN");
  const input = parse(mcpPersonalCredentialSchema, raw);
  const company = companyOf(session);
  const row = await loadVisibleRow(input.serverId, company);
  assertPersonalServer(row);
  const authHeader = validatedHeader(input.authType, input.authHeader, row);
  const previous = await db.orm.public.McpUserCredential.where({ serverId: row.id, userId: session.user.id })
    .select("id", "authType", "authSecret")
    .first();
  if (previous?.authType === "oauth") {
    await revokeAndForget({ serverId: row.id, credentialId: previous.id }, row.internal);
  }
  const authSecret = sealedSecret(input, previous);
  const settings = { enabled: input.enabled, authType: input.authType, authHeader, authSecret };
  await db.transaction(async (tx) => {
    const created = await tx.orm.public.McpUserCredential.createAndCount(
      [{ serverId: row.id, userId: session.user.id, memberId: null, ...settings }],
      { onConflict: "skip", conflictOn: ["serverId", "userId"] },
    );
    if (!created) {
      await tx.orm.public.McpUserCredential.where({ serverId: row.id, userId: session.user.id }).updateAndCount(settings);
    }
  });
  const saved = await db.orm.public.McpUserCredential.where({ serverId: row.id, userId: session.user.id })
    .select("id", "enabled", "authType", "authHeader", "authSecret")
    .first();
  if (saved) forgetUpstreamCredential(row.id, saved.id);
  await writeAudit({
    actor: session.user.id,
    action: "mcp_personal_credential.save",
    objectType: "mcp_server",
    objectId: row.id,
    after: {
      userId: session.user.id,
      enabled: input.enabled,
      authType: input.authType,
      hasSecret: Boolean(authSecret),
    },
  });
  const currentTools = toolSpecs(row.tools);
  if (saved?.enabled && row.kind === "remote" && currentTools.length === 0) {
    const savedAuthType = isStaticAuthType(saved.authType) ? saved.authType : "none";
    const base = serverRecord(row);
    const personalRecord: McpServerRecord = {
      ...base,
      authType: savedAuthType,
      authHeader: installedAuthName(savedAuthType, saved.authHeader, row),
      authSecret: savedAuthType === "none" ? "" : saved.authSecret,
      credentialId: saved.id,
    };
    const result = await probe(personalRecord);
    if (result.connected && currentTools.length === 0) {
      const refreshed = await storeProbe(row.id, result);
      return { server: scopedView(refreshed, session) };
    }
  }
  return { server: scopedView(await loadRow(row.id), session) };
}

export async function deletePersonalMcpCredential(rawServerId: unknown) {
  const session = await requireActor();
  if (!canConnectPersonalMcp(session)) throw new AuthError("FORBIDDEN");
  const serverId = parse(mcpServerIdSchema, rawServerId);
  const row = await loadVisibleRow(serverId, companyOf(session));
  const existing = await db.orm.public.McpUserCredential.where({ serverId: row.id, userId: session.user.id })
    .select("id", "authType")
    .include("oauthLogin", (login) => login.select("status"))
    .first();
  if (existing) {
    if (existing.oauthLogin || existing.authType === "oauth") {
      await revokeAndForget({ serverId: row.id, credentialId: existing.id }, row.internal);
    }
    await db.orm.public.McpUserCredential.where({ id: existing.id }).deleteAndCount();
    forgetUpstreamCredential(row.id, existing.id);
    await writeAudit({
      actor: session.user.id,
      action: "mcp_personal_credential.delete",
      objectType: "mcp_server",
      objectId: row.id,
      before: { userId: session.user.id, authType: existing.authType },
    });
  }
  return { server: scopedView(await loadRow(row.id), session) };
}

async function requireMemberCredentialAdmin() {
  const session = await requireActor();
  const company = companyOf(session);
  if (!mcpAccess(session, company).canInstall || !hasPerm(session.permissions, PERMISSIONS.TENANCY_MANAGE)) {
    throw new AuthError("FORBIDDEN");
  }
  return { session, company };
}

export async function saveMemberMcpCredential(raw: unknown) {
  const { session, company } = await requireMemberCredentialAdmin();
  const input = parse(mcpMemberCredentialSchema, raw);
  const member = await db.orm.public.Member.where({ id: input.memberId }).select("id", "orgId").first();
  if (!member || !inCompany(session, member.orgId)) throw new Error("MEMBER_NOT_FOUND");
  const row = await loadVisibleRow(input.serverId, company);
  assertPersonalServer(row);
  const authHeader = validatedHeader(input.authType, input.authHeader, row);
  const previous = await db.orm.public.McpUserCredential.where({ serverId: row.id, memberId: member.id })
    .select("id", "authType", "authSecret")
    .first();
  if (previous?.authType === "oauth") {
    await revokeAndForget({ serverId: row.id, credentialId: previous.id }, row.internal);
  }
  const authSecret = sealedSecret(input, previous);
  const settings = { enabled: input.enabled, authType: input.authType, authHeader, authSecret };
  await db.transaction(async (tx) => {
    const created = await tx.orm.public.McpUserCredential.createAndCount(
      [{ serverId: row.id, userId: null, memberId: member.id, ...settings }],
      { onConflict: "skip", conflictOn: ["serverId", "memberId"] },
    );
    if (!created) {
      await tx.orm.public.McpUserCredential.where({ serverId: row.id, memberId: member.id }).updateAndCount(settings);
    }
  });
  const saved = await db.orm.public.McpUserCredential.where({ serverId: row.id, memberId: member.id })
    .select("id")
    .first();
  if (saved) forgetUpstreamCredential(row.id, saved.id);
  await writeAudit({
    actor: session.user.id,
    action: "mcp_member_credential.save",
    objectType: "mcp_server",
    objectId: row.id,
    after: {
      memberId: member.id,
      orgId: member.orgId,
      enabled: input.enabled,
      authType: input.authType,
      hasSecret: Boolean(authSecret),
    },
  });
  return { credentialId: saved?.id ?? "", serverId: row.id, memberId: member.id };
}

export async function deleteMemberMcpCredential(raw: unknown) {
  const { session, company } = await requireMemberCredentialAdmin();
  const input = parse(mcpMemberCredentialTargetSchema, raw);
  const member = await db.orm.public.Member.where({ id: input.memberId }).select("id", "orgId").first();
  if (!member || !inCompany(session, member.orgId)) throw new Error("MEMBER_NOT_FOUND");
  const row = await loadVisibleRow(input.serverId, company);
  const existing = await db.orm.public.McpUserCredential.where({ serverId: row.id, memberId: member.id })
    .select("id", "authType")
    .include("oauthLogin", (login) => login.select("status"))
    .first();
  if (existing) {
    if (existing.oauthLogin || existing.authType === "oauth") {
      await revokeAndForget({ serverId: row.id, credentialId: existing.id }, row.internal);
    }
    await db.orm.public.McpUserCredential.where({ id: existing.id }).deleteAndCount();
    forgetUpstreamCredential(row.id, existing.id);
    await writeAudit({
      actor: session.user.id,
      action: "mcp_member_credential.delete",
      objectType: "mcp_server",
      objectId: row.id,
      before: { memberId: member.id, orgId: member.orgId, authType: existing.authType },
    });
  }
  return { deleted: Boolean(existing), serverId: row.id, memberId: member.id };
}
