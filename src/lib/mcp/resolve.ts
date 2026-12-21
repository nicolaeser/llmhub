import { MCP_ACCESS_LEVELS, MCP_ACTIONS, MCP_RULE_ACCESS } from "@/schemas/mcp";
import { mcpOnlyKind } from "@/lib/keys/kind";
import type { Principal } from "@/types/gateway";
import type {
  McpAccessGrant,
  McpAccessLevel,
  McpAccessSource,
  McpAssignmentRule,
  McpAssignmentView,
  McpCeiling,
  McpChain,
  McpEffectiveServer,
  McpExplanation,
  McpRuleAccess,
  McpServerPolicy,
  McpToolAction,
  McpToolActions,
  McpRuleScope,
  McpTargetOption,
  McpToolSpec,
} from "@/types/mcp";

const CHAIN_COLUMNS = [
  ["orgId", "org"],
  ["teamId", "team"],
  ["projectId", "project"],
  ["memberId", "member"],
  ["userId", "user"],
  ["keyId", "key"],
] as const satisfies readonly (readonly [keyof McpChain, McpRuleScope])[];

type ChainColumn = (typeof CHAIN_COLUMNS)[number][0];

export function chainOf(principal: Principal): McpChain {
  const projectId = principal.key?.project_id ?? "";
  const memberId = principal.memberId;
  const userId = !memberId && !projectId && principal.userId ? principal.userId : "";
  return {
    orgId: principal.orgId,
    teamId: principal.teamId,
    projectId,
    memberId,
    keyId: principal.key?.token_id ?? "",
    ...(userId ? { userId } : {}),
    serverIds: principal.key?.mcp_server_ids ?? [],
    keyNarrowsOnly: principal.key ? mcpOnlyKind(principal.key.kind) : false,
  };
}

function whitelisted(chain: Pick<McpChain, "serverIds" | "keyNarrowsOnly">, serverId: string): boolean {
  if (chain.keyNarrowsOnly) return Boolean(chain.serverIds?.includes(serverId));
  return !chain.serverIds?.length || chain.serverIds.includes(serverId);
}

export function chainForTarget(scope: McpRuleScope, option: McpTargetOption): McpChain {
  const projectId = scope === "project" ? option.id : option.projectId;
  const memberId = scope === "member" ? option.id : option.memberId;
  const userId = scope === "user" ? option.id : option.userId;
  return {
    orgId: scope === "org" ? option.id : option.orgId,
    teamId: scope === "team" ? option.id : option.teamId,
    projectId,
    memberId,
    keyId: scope === "key" ? option.id : "",
    ...(userId && !projectId && !memberId ? { userId } : {}),
    serverIds: option.serverIds,
    keyNarrowsOnly: scope === "key" && option.narrowsOnly,
  };
}

function chainValue(chain: McpChain, column: ChainColumn): string {
  if (column === "userId") return chain.memberId || chain.projectId ? "" : (chain.userId ?? "");
  return chain[column];
}

export function chainIds(chain: McpChain): Record<McpRuleScope, string> {
  return Object.fromEntries(CHAIN_COLUMNS.map(([column, scope]) => [scope, chainValue(chain, column)])) as Record<McpRuleScope, string>;
}

export function chainIsEmpty(chain: McpChain): boolean {
  return CHAIN_COLUMNS.every(([column]) => !chainValue(chain, column));
}

export function inChain(rule: Partial<Pick<McpAssignmentRule, ChainColumn>>, chain: McpChain): boolean {
  return CHAIN_COLUMNS.some(([column]) => {
    const value = rule[column];
    return Boolean(value) && value === chainValue(chain, column);
  });
}

export function isToolAction(value: unknown): value is McpToolAction {
  return typeof value === "string" && (MCP_ACTIONS as readonly string[]).includes(value);
}

export function toolActionsOf(raw: unknown): McpToolActions {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, McpToolAction] => isToolAction(entry[1])));
}

export function classifyTools(tools: McpToolSpec[], actions: McpToolActions): McpToolSpec[] {
  return tools.map((tool) => {
    const action = actions[tool.name];
    return action ? { ...tool, action } : tool;
  });
}

const LEVEL_ACTIONS: Record<Exclude<McpAccessLevel, "all">, readonly McpToolAction[]> = {
  none: [],
  read: ["read"],
  write: ["read", "write"],
};

export const RULE_SCOPE_ORDER: readonly McpRuleScope[] = CHAIN_COLUMNS.map(([, scope]) => scope);

function isAccessLevel(value: unknown): value is McpAccessLevel {
  return typeof value === "string" && (MCP_ACCESS_LEVELS as readonly string[]).includes(value);
}

function isRuleAccess(value: unknown): value is McpRuleAccess {
  return typeof value === "string" && (MCP_RULE_ACCESS as readonly string[]).includes(value);
}

export function ruleAccessOf(value: string): McpRuleAccess {
  return isRuleAccess(value) ? value : "inherit";
}

export function defaultAccessOf(server: { global: boolean; globalAccess: string }): McpAccessLevel {
  if (!server.global) return "none";
  return isAccessLevel(server.globalAccess) && server.globalAccess !== "none" ? server.globalAccess : "all";
}

export function levelRank(level: McpAccessLevel): number {
  return MCP_ACCESS_LEVELS.indexOf(level);
}

export function levelIncludes(level: McpAccessLevel, tool: Pick<McpToolSpec, "action">): boolean {
  if (level === "all") return true;
  return Boolean(tool.action && LEVEL_ACTIONS[level].includes(tool.action));
}

export function grantAllows(grant: McpAccessGrant, tool: Pick<McpToolSpec, "name" | "action">): boolean {
  if (grant.blockedTools.includes(tool.name)) return false;
  if (grant.access === "inherit") return true;
  return levelIncludes(grant.access, tool) || grant.extraTools.includes(tool.name);
}

export function withToolVisible(
  grant: McpAccessGrant,
  tool: Pick<McpToolSpec, "name" | "action">,
  visible: boolean,
): Pick<McpAccessGrant, "extraTools" | "blockedTools"> {
  const extraTools = grant.extraTools.filter((name) => name !== tool.name);
  const blockedTools = grant.blockedTools.filter((name) => name !== tool.name);
  const covered = grant.access === "inherit" || levelIncludes(grant.access, tool);
  if (visible && !covered) extraTools.push(tool.name);
  if (!visible && covered) blockedTools.push(tool.name);
  return { extraTools, blockedTools };
}

export function cleanGrant(grant: McpAccessGrant, known?: ReadonlySet<string>): McpAccessGrant | null {
  const keep = (names: string[]) => [...new Set(names)].filter((name) => !known || known.has(name));
  const blockedTools = grant.access === "none" ? [] : keep(grant.blockedTools);
  const extraTools =
    grant.access === "inherit" || grant.access === "all" ? [] : keep(grant.extraTools).filter((name) => !blockedTools.includes(name));
  if (grant.access === "inherit" && !blockedTools.length) return null;
  return { access: grant.access, extraTools, blockedTools };
}

function catalogOf(server: Pick<McpServerPolicy, "toolsRestricted" | "allowedTools" | "tools">): McpToolSpec[] {
  if (!server.toolsRestricted) return server.tools;
  const allowed = new Set(server.allowedTools);
  return server.tools.filter((tool) => allowed.has(tool.name));
}

export function scopeRank(scope: McpRuleScope): number {
  return RULE_SCOPE_ORDER.indexOf(scope);
}

type Resolved<T> = {
  state: McpExplanation["state"];
  level: McpAccessLevel;
  limitedBy: T | "default" | null;
  usesDefault: boolean;
  tools: McpToolSpec[];
};

type GrantPolicy = Pick<McpServerPolicy, "defaultAccess" | "toolsRestricted" | "allowedTools" | "tools">;

function resolveGrants<T extends McpAccessGrant>(server: GrantPolicy, rules: readonly T[]): Resolved<T> {
  const levelled = rules.filter((rule) => rule.access !== "inherit");
  const usesDefault = levelled.length === 0;
  if (usesDefault && server.defaultAccess === "none") {
    return { state: "none", level: "none", limitedBy: null, usesDefault, tools: [] };
  }
  const blocking = levelled.find((rule) => rule.access === "none" && rule.extraTools.length === 0);
  if (blocking) return { state: "blocked", level: "none", limitedBy: blocking, usesDefault, tools: [] };
  let level: McpAccessLevel = usesDefault ? server.defaultAccess : "all";
  let limitedBy: T | "default" | null = usesDefault ? "default" : null;
  for (const rule of levelled) {
    if (rule.access === "inherit") continue;
    if (limitedBy === null || levelRank(rule.access) < levelRank(level)) {
      level = rule.access;
      limitedBy = rule;
    }
  }
  const base: McpAccessGrant = { access: usesDefault ? server.defaultAccess : "inherit", extraTools: [], blockedTools: [] };
  const tools = catalogOf(server).filter((tool) => grantAllows(base, tool) && rules.every((rule) => grantAllows(rule, tool)));
  return { state: "granted", level, limitedBy, usesDefault, tools };
}

function narrowed<T extends McpAccessGrant>(resolved: Resolved<T>, narrowing: readonly T[]): Resolved<T> {
  if (!narrowing.length || resolved.state !== "granted") return resolved;
  const tools = resolved.tools.filter((tool) => narrowing.every((rule) => grantAllows(rule, tool)));
  const blocking = narrowing.find((rule) => rule.access === "none" && rule.extraTools.length === 0);
  if (blocking) return { ...resolved, state: "blocked", level: "none", limitedBy: blocking, tools: [] };
  let { level, limitedBy } = resolved;
  for (const rule of narrowing) {
    if (rule.access !== "inherit" && levelRank(rule.access) < levelRank(level)) {
      level = rule.access;
      limitedBy = rule;
    }
  }
  return { ...resolved, level, limitedBy, tools };
}

function resolveInChain<T extends McpAccessGrant>(
  server: GrantPolicy,
  rules: readonly T[],
  chain: Pick<McpChain, "keyNarrowsOnly">,
  isKeyRule: (rule: T) => boolean,
): Resolved<T> {
  if (!chain.keyNarrowsOnly) return resolveGrants(server, rules);
  const owner = rules.filter((rule) => !isKeyRule(rule));
  return narrowed(resolveGrants(server, owner), rules.filter(isKeyRule));
}

function sourceOf(limitedBy: McpAssignmentView | "default" | null): McpAccessSource | null {
  if (limitedBy === "default") return { kind: "default" };
  return limitedBy ? { kind: "rule", rule: limitedBy } : null;
}

const COLUMN_SCOPES = [
  ["keyId", "key"],
  ["userId", "user"],
  ["memberId", "member"],
  ["projectId", "project"],
  ["teamId", "team"],
  ["orgId", "org"],
] as const satisfies readonly (readonly [ChainColumn, McpRuleScope])[];

function ruleScope(rule: McpAssignmentRule): McpRuleScope {
  return COLUMN_SCOPES.find(([column]) => Boolean(rule[column]))?.[1] ?? "key";
}

function pinnedTools(
  server: Pick<McpServerPolicy, "toolsRestricted" | "allowedTools">,
  rules: readonly McpAccessGrant[],
  tools: readonly McpToolSpec[],
): string[] {
  const named = new Set([...(server.toolsRestricted ? server.allowedTools : []), ...rules.flatMap((rule) => rule.extraTools)]);
  return tools.filter((tool) => named.has(tool.name)).map((tool) => tool.name);
}

export function effectiveServers(servers: McpServerPolicy[], rules: McpAssignmentRule[], chain: McpChain): McpEffectiveServer[] {
  const out: McpEffectiveServer[] = [];
  for (const server of servers) {
    if (!server.enabled || !whitelisted(chain, server.id)) continue;
    const matching = rules
      .filter((rule) => rule.serverId === server.id && inChain(rule, chain))
      .sort((a, b) => scopeRank(ruleScope(a)) - scopeRank(ruleScope(b)));
    const resolved = resolveInChain(server, matching, chain, (rule) => ruleScope(rule) === "key");
    if (resolved.state === "granted" && resolved.tools.length) {
      const pinned = pinnedTools(server, matching, resolved.tools);
      out.push({
        serverId: server.id,
        serverName: server.name,
        tools: resolved.tools,
        level: resolved.level,
        ...(pinned.length ? { pinned } : {}),
      });
    }
  }
  return out;
}

function chainMatch(view: McpAssignmentView, chain: McpChain): boolean {
  const column = CHAIN_COLUMNS.find(([, scope]) => scope === view.scope)?.[0];
  if (!column) return false;
  const value = chainValue(chain, column);
  return Boolean(value) && value === view.id;
}

function rulesInChain(assignments: readonly McpAssignmentView[], chain: McpChain): McpAssignmentView[] {
  return assignments.filter((view) => chainMatch(view, chain)).sort((a, b) => scopeRank(a.scope) - scopeRank(b.scope));
}

export function explainAccess(server: GrantPolicy, assignments: readonly McpAssignmentView[], chain: McpChain): McpExplanation {
  const steps = rulesInChain(assignments, chain);
  const resolved = resolveInChain(server, steps, chain, (rule) => rule.scope === "key");
  return {
    state: resolved.state,
    level: resolved.level,
    limitedBy: sourceOf(resolved.limitedBy),
    steps,
    usesDefault: resolved.usesDefault,
    tools: resolved.tools.map((tool) => tool.name),
  };
}

export function ceilingOf(server: GrantPolicy, above: readonly McpAssignmentView[], narrowOnly = false): McpCeiling {
  if (!narrowOnly && !above.some((rule) => rule.access !== "inherit")) {
    const catalog = new Set(catalogOf(server).map((tool) => tool.name));
    const hidden = new Set(above.flatMap((rule) => rule.blockedTools));
    return { level: null, limitedBy: null, allows: (tool) => catalog.has(tool.name) && !hidden.has(tool.name) };
  }
  const resolved = resolveGrants(server, above);
  const names = new Set(resolved.tools.map((tool) => tool.name));
  return { level: resolved.level, limitedBy: sourceOf(resolved.limitedBy), allows: (tool) => names.has(tool.name) };
}
