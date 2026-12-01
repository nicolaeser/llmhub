import "server-only";
import type { ModelAccessor, ModelCallbackTools } from "@prisma/orm-postgres/orm-client";
import type { Contract } from "@/generated/prisma/contract";
import db from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { AuthError } from "@/lib/auth/errors";
import { requireActor } from "@/lib/auth/guards";
import { companyOf, keyVisibleTo } from "@/lib/auth/scope";
import { resolveKeyTenancy } from "@/lib/gateway/access/key-tenancy";
import { asStringArray } from "@/lib/gateway/core";
import { assignmentData, assignmentViews, mcpAssignmentRules } from "@/lib/mcp/assignments";
import { toolSpecs } from "@/lib/mcp/client";
import { classifyTools, cleanGrant, defaultAccessOf, toolActionsOf } from "@/lib/mcp/resolve";
import { serverKindOf } from "@/lib/mcp/toolset";
import { managesMcpRules, visibleToCompany } from "@/lib/mcp/scope";
import { keyMcpAccessSchema } from "@/schemas/mcp";

import type { AuthenticatedSession } from "@/types/auth";
import type { McpChain, McpKeyAccess, McpKeyServerAccess } from "@/types/mcp";

type AssignmentFields = ModelAccessor<Contract, "McpAssignment", "public">;
type AssignmentTools = ModelCallbackTools<Contract, "McpAssignment", "public">;

type KeyRow = {
  id: string;
  keyAlias: string | null;
  prefix: string;
  userId: string | null;
  orgId: string | null;
  teamId: string | null;
  projectId: string | null;
  memberId: string | null;
};

function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error("VALIDATION");
  return parsed.data;
}

async function mcpRulesSession(): Promise<{ session: AuthenticatedSession; company: string | null }> {
  const session = await requireActor();
  const company = companyOf(session);
  if (!managesMcpRules(session, company)) throw new AuthError("FORBIDDEN");
  return { session, company };
}

async function editableKey(keyId: unknown): Promise<{ session: AuthenticatedSession; key: KeyRow; company: string | null }> {
  const { session, company } = await mcpRulesSession();
  if (typeof keyId !== "string" || !keyId) throw new Error("MISSING_ID");
  const key = await db.orm.public.VirtualKey.where({ id: keyId })
    .select("id", "keyAlias", "prefix", "userId", "orgId", "teamId", "projectId", "memberId")
    .first();
  if (!key || !keyVisibleTo(session, key)) throw new Error("NOT_FOUND");
  return { session, key, company };
}

async function chainOfKey(key: KeyRow): Promise<McpChain> {
  const { tenancy } = await resolveKeyTenancy(key);
  return {
    orgId: tenancy.orgId || key.orgId || "",
    teamId: tenancy.teamId,
    projectId: tenancy.projectId,
    memberId: tenancy.memberId,
    keyId: key.id,
  };
}

function visibleServers(company: string | null) {
  return company ? db.orm.public.McpServer.where(visibleToCompany(company)) : db.orm.public.McpServer;
}

function chainWhere(chain: McpChain) {
  return (assignment: AssignmentFields, { fns }: AssignmentTools) =>
    fns.or(
      assignment.keyId.eq(chain.keyId),
      ...(chain.orgId ? [assignment.orgId.eq(chain.orgId)] : []),
      ...(chain.teamId ? [assignment.teamId.eq(chain.teamId)] : []),
      ...(chain.projectId ? [assignment.projectId.eq(chain.projectId)] : []),
      ...(chain.memberId ? [assignment.memberId.eq(chain.memberId)] : []),
    );
}

async function accessOf(key: KeyRow, company: string | null): Promise<McpKeyAccess> {
  const chain = await chainOfKey(key);
  const servers = await visibleServers(company)
    .select(
      "id",
      "name",
      "description",
      "kind",
      "enabled",
      "template",
      "global",
      "globalAccess",
      "toolsRestricted",
      "allowedTools",
      "tools",
      "toolActions",
    )
    .include("installations", (installations) => installations.where({ orgId: chain.orgId }).select("enabled"))
    .include("assignments", (assignments) => assignments.where(chainWhere(chain)).with(mcpAssignmentRules))
    .orderBy((server) => server.name.asc())
    .all();
  return {
    keyId: key.id,
    label: key.keyAlias || key.prefix,
    company: chain.orgId,
    chain,
    servers: servers.map((server): McpKeyServerAccess => {
      const rules = assignmentViews(server.assignments);
      return {
        serverId: server.id,
        name: server.name,
        description: server.description,
        kind: serverKindOf(server.kind),
        enabled: server.enabled,
        template: server.template,
        connected: !server.template || server.installations.some((row) => row.enabled),
        defaultAccess: defaultAccessOf(server),
        toolsRestricted: server.toolsRestricted,
        allowedTools: asStringArray(server.allowedTools),
        tools: classifyTools(toolSpecs(server.tools), toolActionsOf(server.toolActions)),
        inherited: rules.filter((rule) => rule.scope !== "key"),
        rule: rules.find((rule) => rule.scope === "key") ?? null,
      };
    }),
  };
}

export async function loadKeyMcpAccess(keyId: unknown): Promise<McpKeyAccess> {
  const { key, company } = await editableKey(keyId);
  return accessOf(key, company);
}

export async function saveKeyMcpAccess(raw: unknown): Promise<McpKeyAccess> {
  await mcpRulesSession();
  const input = parse(keyMcpAccessSchema, raw);
  const { session, key, company } = await editableKey(input.keyId);
  const ids = [...new Set(input.servers.map((entry) => entry.serverId))];
  if (ids.length !== input.servers.length) throw new Error("VALIDATION");
  const servers = ids.length
    ? await visibleServers(company)
        .where((server) => server.id.in(ids))
        .select("id", "tools")
        .all()
    : [];
  if (servers.length !== ids.length) throw new Error("NOT_FOUND");
  const byId = new Map(servers.map((server) => [server.id, server]));
  const rows: ReturnType<typeof assignmentData>[] = [];
  const summary: { serverId: string; access: string; extraTools: string[]; blockedTools: string[] }[] = [];
  for (const entry of input.servers) {
    const server = byId.get(entry.serverId)!;
    const known = new Set(toolSpecs(server.tools).map((tool) => tool.name));
    const grant = cleanGrant(entry, known);
    summary.push({
      serverId: entry.serverId,
      access: grant?.access ?? "inherit",
      extraTools: grant?.extraTools ?? [],
      blockedTools: grant?.blockedTools ?? [],
    });
    if (grant) rows.push(assignmentData(entry.serverId, { scope: "key", id: key.id, ...grant }));
  }
  await db.transaction(async (tx) => {
    if (ids.length) {
      await tx.orm.public.McpAssignment.where({ keyId: key.id })
        .where((assignment) => assignment.serverId.in(ids))
        .deleteAndCount();
    }
    if (rows.length) await tx.orm.public.McpAssignment.createAndCount(rows);
  });

  await writeAudit({
    actor: session.user.id,
    action: "mcp_key_access.save",
    objectType: "virtual_key",
    objectId: key.id,
    after: { servers: summary },
  });
  return accessOf(key, company);
}
