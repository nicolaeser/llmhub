import "server-only";
import db from "@/lib/db/prisma";
import { AuthError } from "@/lib/auth/errors";
import { requireActor } from "@/lib/auth/guards";
import { companyOf, inCompany, keyVisibleTo } from "@/lib/auth/scope";
import { resolveKeyTenancy } from "@/lib/gateway/access/key-tenancy";
import { asStringArray } from "@/lib/gateway/core";
import { keyKindOf, mcpOnlyKind } from "@/lib/keys/kind";
import { assignmentViews, mcpAssignmentRules } from "@/lib/mcp/assignments";
import { toolSpecs } from "@/lib/mcp/client";
import { personalPossible, serverInstanceReadiness, whitelistAllows } from "@/lib/mcp/readiness";
import { classifyTools, defaultAccessOf, explainAccess, toolActionsOf } from "@/lib/mcp/resolve";
import { editsMcpRules, managesMcp, mcpRuleCompany, visibleToCompany } from "@/lib/mcp/scope";
import { credentialFallbackOf, credentialModeOf, loadMcpServers } from "@/lib/mcp/toolset";
import { allocateTools, MAX_MCP_TOOLS } from "@/lib/mcp/tool-names";
import { textList } from "@/lib/utils/lists";
import { mcpDiagnoseSchema } from "@/schemas/mcp-readiness";
import type { AuthenticatedSession } from "@/types/auth";
import type { KeyBindingRow } from "@/types/keys";
import type {
  McpAccessLevel,
  McpAssignmentView,
  McpChain,
  McpChatInjection,
  McpCredentialFallback,
  McpCredentialGap,
  McpCredentialMode,
  McpDiagnosis,
  McpDiagnosisStep,
  McpDiagnosisSubject,
  McpEffectiveServer,
  McpExplanation,
  McpInstanceReadiness,
  McpToolSpec,
} from "@/types/mcp";

export type DiagnosisServer = {
  id: string;
  name: string;
  enabled: boolean;
  defaultAccess: McpAccessLevel;
  toolsRestricted: boolean;
  allowedTools: string[];
  tools: McpToolSpec[];
  rules: McpAssignmentView[];
  credentialMode: McpCredentialMode;
  credentialFallback: McpCredentialFallback;
};

export type CredentialFacts = {
  granted: { level: McpAccessLevel; tools: string[] } | null;
  lacking: boolean;
  companyConnected: boolean;
  instances?: McpInstanceReadiness[];
  chat?: McpChatInjection;
};

type AccessResult = { steps: McpDiagnosisStep[]; explained: McpExplanation | null };

type Subject = { chain: McpChain; label: string; active: boolean; orgId: string | null };

function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error("VALIDATION");
  return parsed.data;
}

function policyOf(server: DiagnosisServer, restricted = server.toolsRestricted) {
  return { defaultAccess: server.defaultAccess, toolsRestricted: restricted, allowedTools: server.allowedTools, tools: server.tools };
}

export function accessSteps(server: DiagnosisServer, chain: McpChain): AccessResult {
  const steps: McpDiagnosisStep[] = [{ check: "enabled", ok: server.enabled }];
  if (!server.enabled) return { steps, explained: null };
  if (chain.keyId) {
    const ok = whitelistAllows(chain, server.id);
    steps.push({ check: "whitelist", ok, serverIds: [...(chain.serverIds ?? [])], narrowsOnly: Boolean(chain.keyNarrowsOnly) });
    if (!ok) return { steps, explained: null };
  }
  const explained = explainAccess(policyOf(server), server.rules, chain);
  const defaulted = explained.state !== "none";
  steps.push({ check: "default", ok: defaulted, usesDefault: explained.usesDefault, defaultAccess: server.defaultAccess });
  if (!defaulted) return { steps, explained: null };
  const blocked = explained.state === "blocked";
  const rule = blocked && explained.limitedBy?.kind === "rule" ? explained.limitedBy.rule : null;
  steps.push({ check: "blocked", ok: !blocked, rule });
  if (blocked) return { steps, explained: null };
  const reachable = explainAccess(policyOf(server, false), server.rules, chain).tools.length;
  steps.push({
    check: "level",
    ok: reachable > 0,
    level: explained.level,
    limitedBy: explained.limitedBy,
    catalogCount: server.tools.length,
    reachable,
  });
  if (!reachable) return { steps, explained: null };
  const allowed = explained.tools.length > 0;
  steps.push({
    check: "allowlist",
    ok: allowed,
    restricted: server.toolsRestricted,
    allowed: server.toolsRestricted ? server.allowedTools.length : server.tools.length,
  });
  return { steps, explained: allowed ? explained : null };
}

function credentialGap(server: DiagnosisServer, chain: McpChain): McpCredentialGap {
  if (server.credentialMode === "person") return personalPossible(chain) ? "personal" : "person_only";
  return server.credentialMode === "company" ? "company" : "shared";
}

function usesCompany(server: DiagnosisServer, facts: CredentialFacts): boolean {
  if (server.credentialMode === "company") return true;
  return server.credentialMode === "person" && server.credentialFallback === "company" && !facts.granted;
}

export function credentialSteps(
  server: DiagnosisServer,
  chain: McpChain,
  explained: McpExplanation,
  facts: CredentialFacts,
): McpDiagnosisStep[] {
  const ok = !facts.lacking;
  const steps: McpDiagnosisStep[] = [
    {
      check: "credentials",
      ok,
      mode: server.credentialMode,
      fallback: server.credentialFallback,
      missing: ok ? null : credentialGap(server, chain),
    },
  ];
  if (usesCompany(server, facts)) steps.push({ check: "company", ok: facts.companyConnected, companyId: chain.orgId });
  if (!ok) return steps;
  steps.push({
    check: "ready",
    ok: Boolean(facts.granted),
    level: facts.granted?.level ?? explained.level,
    tools: facts.granted?.tools ?? [],
  });
  return steps;
}

export function diagnosisOf(
  server: DiagnosisServer,
  subject: McpDiagnosis["subject"],
  chain: McpChain,
  facts: CredentialFacts | null,
): McpDiagnosis {
  const access = accessSteps(server, chain);
  const steps = access.explained && facts ? [...access.steps, ...credentialSteps(server, chain, access.explained, facts)] : access.steps;
  const last = steps[steps.length - 1];
  const ready = last?.check === "ready" && last.ok;
  return {
    subject,
    server: { id: server.id, name: server.name },
    steps,
    ready,
    level: ready && last?.check === "ready" ? last.level : "none",
    tools: ready && last?.check === "ready" ? last.tools : [],
    ...(facts?.instances ? { instances: facts.instances } : {}),
    ...(ready && facts?.chat ? { chat: facts.chat } : {}),
  };
}

async function tenancyChain(row: KeyBindingRow, extra: Partial<McpChain> = {}): Promise<{ chain: McpChain; active: boolean }> {
  const { tenancy, active } = await resolveKeyTenancy(row);
  const userId = !tenancy.memberId && !tenancy.projectId ? tenancy.userId : "";
  return {
    active,
    chain: {
      orgId: tenancy.orgId || row.orgId || "",
      teamId: tenancy.teamId,
      projectId: tenancy.projectId,
      memberId: tenancy.memberId,
      keyId: "",
      ...(userId ? { userId } : {}),
      ...extra,
    },
  };
}

const UNBOUND = { userId: null, memberId: null, projectId: null, teamId: null, orgId: null };

async function subjectOf(session: AuthenticatedSession, subject: McpDiagnosisSubject): Promise<Subject> {
  if (subject.kind === "user") {
    const user = await db.orm.public.User.select("id", "username", "email", "orgId").where({ id: subject.id }).first();
    if (!user || !inCompany(session, user.orgId)) throw new Error("NOT_FOUND");
    const { chain, active } = await tenancyChain({ ...UNBOUND, userId: user.id, orgId: user.orgId });
    return { chain, active, label: user.username || user.email, orgId: user.orgId };
  }
  if (subject.kind === "member") {
    const member = await db.orm.public.Member.select("id", "name", "email", "orgId", "teamId").where({ id: subject.id }).first();
    if (!member || !inCompany(session, member.orgId)) throw new Error("NOT_FOUND");
    const { chain, active } = await tenancyChain({ ...UNBOUND, memberId: member.id, orgId: member.orgId, teamId: member.teamId });
    return { chain, active, label: member.name || member.email, orgId: member.orgId };
  }
  if (subject.kind === "project") {
    const project = await db.orm.public.Project.select("id", "alias", "orgId", "teamId").where({ id: subject.id }).first();
    if (!project?.orgId || !inCompany(session, project.orgId)) throw new Error("NOT_FOUND");
    const { chain, active } = await tenancyChain({ ...UNBOUND, projectId: project.id, orgId: project.orgId, teamId: project.teamId });
    return { chain, active, label: project.alias, orgId: project.orgId };
  }
  const key = await db.orm.public.VirtualKey.select(
    "id",
    "keyAlias",
    "prefix",
    "kind",
    "mcpServerIds",
    "userId",
    "orgId",
    "teamId",
    "projectId",
    "memberId",
  )
    .where({ id: subject.id })
    .first();
  if (!key || !keyVisibleTo(session, key)) throw new Error("NOT_FOUND");
  const { chain, active } = await tenancyChain(key, {
    keyId: key.id,
    serverIds: textList(key.mcpServerIds),
    keyNarrowsOnly: mcpOnlyKind(keyKindOf(key.kind)),
  });
  return { chain, active, label: key.keyAlias || key.prefix, orgId: chain.orgId || null };
}

async function diagnosisServer(company: string | null, serverId: string): Promise<DiagnosisServer> {
  const servers = company ? db.orm.public.McpServer.where(visibleToCompany(company)) : db.orm.public.McpServer;
  const row = await servers
    .where({ id: serverId })
    .select(
      "id",
      "name",
      "enabled",
      "global",
      "globalAccess",
      "kind",
      "credentialMode",
      "credentialFallback",
      "toolsRestricted",
      "allowedTools",
      "tools",
      "toolActions",
    )
    .include("assignments", (assignments) => assignments.with(mcpAssignmentRules))
    .first();
  if (!row) throw new Error("NOT_FOUND");
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    defaultAccess: defaultAccessOf(row),
    toolsRestricted: row.toolsRestricted,
    allowedTools: asStringArray(row.allowedTools),
    tools: classifyTools(toolSpecs(row.tools), toolActionsOf(row.toolActions)),
    rules: assignmentViews(row.assignments),
    credentialMode: credentialModeOf(row),
    credentialFallback: credentialFallbackOf(row.credentialFallback),
  };
}

export function chatInjection(servers: readonly McpEffectiveServer[], serverId: string): McpChatInjection | undefined {
  const own = servers.find((entry) => entry.serverId === serverId);
  if (!own) return undefined;
  const drop = allocateTools(servers).dropped.find((entry) => entry.serverId === serverId);
  return {
    limit: MAX_MCP_TOOLS,
    servers: servers.length,
    offered: own.tools.length,
    injected: drop ? drop.kept : own.tools.length,
    dropped: drop?.dropped ?? [],
  };
}

async function credentialFacts(server: DiagnosisServer, chain: McpChain): Promise<CredentialFacts> {
  const [loaded, installation, all] = await Promise.all([
    loadMcpServers({ ...chain, serverIds: [server.id] }),
    chain.orgId
      ? db.orm.public.McpInstallation.where({ serverId: server.id, orgId: chain.orgId, enabled: true }).select("id").first()
      : Promise.resolve(null),
    loadMcpServers(chain),
  ]);
  const granted = loaded.servers.find((entry) => entry.serverId === server.id);
  return {
    granted: granted ? { level: granted.level ?? "none", tools: granted.tools.map((tool) => tool.name) } : null,
    lacking: loaded.lackingCredentials.includes(server.id),
    companyConnected: Boolean(installation),
    instances: await serverInstanceReadiness(chain, server.id, loaded.connections.get(server.id) ?? []),
    chat: chatInjection(all.servers, server.id),
  };
}

export async function diagnoseAccess(raw: unknown): Promise<McpDiagnosis> {
  const session = await requireActor();
  if (!editsMcpRules(session)) throw new AuthError("FORBIDDEN");
  const input = parse(mcpDiagnoseSchema, raw);
  const { chain, active, label, orgId } = await subjectOf(session, input.subject);
  const ruleCompany = await mcpRuleCompany(session, orgId);
  const server = await diagnosisServer(companyOf(session) ?? (managesMcp(session) ? null : ruleCompany), input.serverId);
  const view: McpDiagnosis["subject"] = { ...input.subject, label, active, narrowsOnly: Boolean(chain.keyNarrowsOnly) };
  const access = accessSteps(server, chain);
  return diagnosisOf(server, view, chain, access.explained ? await credentialFacts(server, chain) : null);
}
