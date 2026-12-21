import { chainForTarget, chainIds, explainAccess, levelIncludes, levelRank, RULE_SCOPE_ORDER } from "@/lib/mcp/resolve";
import type {
  McpAccessGrant,
  McpAccessLevel,
  McpAccessSource,
  McpAssignmentView,
  McpDiagnosis,
  McpDiagnosisStep,
  McpRuleAccess,
  McpRuleScope,
  McpServerPolicy,
  McpTargetOption,
  McpTargetOptions,
  McpToolSpec,
} from "@/types/mcp";

export const EMPTY_TARGETS: McpTargetOptions = { org: [], team: [], project: [], member: [], user: [], key: [] };

export const GRANT_LEVELS = ["read", "write", "all", "none"] as const satisfies readonly McpAccessLevel[];

export type AccessPolicy = Pick<McpServerPolicy, "defaultAccess" | "toolsRestricted" | "allowedTools" | "tools">;

export function ruleKey(rule: Pick<McpAssignmentView, "scope" | "id">): string {
  return `${rule.scope}:${rule.id}`;
}

export function optionOf(options: McpTargetOptions, rule: Pick<McpAssignmentView, "scope" | "id">): McpTargetOption | null {
  return options[rule.scope].find((item) => item.id === rule.id) ?? null;
}

export function ancestorRules(
  rule: Pick<McpAssignmentView, "scope" | "id">,
  rules: readonly McpAssignmentView[],
  options: McpTargetOptions,
): McpAssignmentView[] {
  const option = optionOf(options, rule);
  if (!option) return [];
  const ids = chainIds(chainForTarget(rule.scope, option));
  return RULE_SCOPE_ORDER.slice(0, RULE_SCOPE_ORDER.indexOf(rule.scope)).flatMap((scope) => {
    const match = ids[scope] ? rules.find((item) => item.scope === scope && item.id === ids[scope]) : undefined;
    return match ? [match] : [];
  });
}

export function newRule(scope: McpRuleScope, option: Pick<McpTargetOption, "id" | "label">, access: McpRuleAccess): McpAssignmentView {
  return { scope, id: option.id, label: option.label, access, extraTools: [], blockedTools: [] };
}

export function catalogTools(policy: Pick<AccessPolicy, "toolsRestricted" | "allowedTools" | "tools">): McpToolSpec[] {
  if (!policy.toolsRestricted) return policy.tools;
  const allowed = new Set(policy.allowedTools);
  return policy.tools.filter((tool) => allowed.has(tool.name));
}

export function levelCounts(policy: Pick<AccessPolicy, "toolsRestricted" | "allowedTools" | "tools">): Record<McpAccessLevel, number> {
  const tools = catalogTools(policy);
  const count = (level: McpAccessLevel) => (level === "none" ? 0 : tools.filter((tool) => levelIncludes(level, tool)).length);
  return { none: 0, read: count("read"), write: count("write"), all: count("all") };
}

export type RuleSummary =
  | { kind: "blocked" }
  | { kind: "only"; tools: number }
  | { kind: "inherit"; hidden: number }
  | { kind: "level"; level: Exclude<McpAccessLevel, "none">; extra: number; hidden: number };

export function ruleSummary(grant: McpAccessGrant): RuleSummary {
  if (grant.access === "none") return grant.extraTools.length ? { kind: "only", tools: grant.extraTools.length } : { kind: "blocked" };
  if (grant.access === "inherit") return { kind: "inherit", hidden: grant.blockedTools.length };
  return {
    kind: "level",
    level: grant.access,
    extra: grant.access === "all" ? 0 : grant.extraTools.length,
    hidden: grant.blockedTools.length,
  };
}

export type GrantMode = "level" | "only" | "inherit";

export function grantModeOf(grant: Pick<McpAccessGrant, "access" | "extraTools">): GrantMode {
  if (grant.access === "inherit") return "inherit";
  return grant.access === "none" && grant.extraTools.length ? "only" : "level";
}

export type RuleResult = { state: "granted"; level: McpAccessLevel; tools: number; total: number } | { state: "blocked" } | { state: "none" };

export type RuleOrigin =
  | { kind: "here" }
  | { kind: "inherited"; from: McpAccessSource | null }
  | { kind: "capped"; from: McpAccessSource; wanted: McpAccessLevel; level: McpAccessLevel };

function isRule(source: McpAccessSource | null, rule: Pick<McpAssignmentView, "scope" | "id">): boolean {
  return source?.kind === "rule" && ruleKey(source.rule) === ruleKey(rule);
}

export function explainRule(
  policy: AccessPolicy,
  rules: readonly McpAssignmentView[],
  rule: McpAssignmentView,
  option: McpTargetOption,
): { result: RuleResult; origin: RuleOrigin } {
  const explanation = explainAccess(policy, rules, chainForTarget(rule.scope, option));
  const result: RuleResult =
    explanation.state === "granted"
      ? { state: "granted", level: explanation.level, tools: explanation.tools.length, total: catalogTools(policy).length }
      : { state: explanation.state };
  if (rule.access === "inherit") return { result, origin: { kind: "inherited", from: explanation.limitedBy } };
  const from = explanation.limitedBy;
  if (from && !isRule(from, rule) && explanation.state !== "none" && levelRank(explanation.level) < levelRank(rule.access)) {
    return { result, origin: { kind: "capped", from, wanted: rule.access, level: explanation.level } };
  }
  return { result, origin: { kind: "here" } };
}

export type RuleRow = {
  rule: McpAssignmentView;
  option: McpTargetOption | null;
  companyId: string;
  result: RuleResult | null;
  origin: RuleOrigin | null;
};

export function companyOfRule(rule: Pick<McpAssignmentView, "scope" | "id">, option: McpTargetOption | null): string {
  if (rule.scope === "org") return rule.id;
  return option?.orgId ?? "";
}

export function ruleRows(policy: AccessPolicy, rules: readonly McpAssignmentView[], options: McpTargetOptions | null): RuleRow[] {
  return [...rules]
    .sort((a, b) => RULE_SCOPE_ORDER.indexOf(a.scope) - RULE_SCOPE_ORDER.indexOf(b.scope) || a.label.localeCompare(b.label))
    .map((rule) => {
      const option = options ? optionOf(options, rule) : null;
      const explained = option ? explainRule(policy, rules, rule, option) : null;
      return {
        rule,
        option,
        companyId: companyOfRule(rule, option),
        result: explained?.result ?? null,
        origin: explained?.origin ?? null,
      };
    });
}

export function rulesOfCompany(rules: readonly McpAssignmentView[], options: McpTargetOptions, orgId: string): McpAssignmentView[] {
  return rules.filter((rule) => companyOfRule(rule, optionOf(options, rule)) === orgId);
}

export function replaceCompanyRules(
  all: readonly McpAssignmentView[],
  saved: readonly McpAssignmentView[],
  options: McpTargetOptions,
  orgId: string,
): McpAssignmentView[] {
  const others = all.filter((rule) => companyOfRule(rule, optionOf(options, rule)) !== orgId);
  return [...others, ...saved];
}

export function upsertRule(rules: readonly McpAssignmentView[], rule: McpAssignmentView): McpAssignmentView[] {
  const key = ruleKey(rule);
  return rules.some((item) => ruleKey(item) === key) ? rules.map((item) => (ruleKey(item) === key ? rule : item)) : [...rules, rule];
}

export function withoutRule(rules: readonly McpAssignmentView[], rule: Pick<McpAssignmentView, "scope" | "id">): McpAssignmentView[] {
  const key = ruleKey(rule);
  return rules.filter((item) => ruleKey(item) !== key);
}

export type SourceValues = { sourceKind: "default" | "rule" | "none"; scope: McpRuleScope | "none"; label: string };

export function sourceValues(source: McpAccessSource | null): SourceValues {
  if (!source) return { sourceKind: "none", scope: "none", label: "" };
  if (source.kind === "default") return { sourceKind: "default", scope: "none", label: "" };
  return { sourceKind: "rule", scope: source.rule.scope, label: source.rule.label };
}

export type StepMessage = { id: string; values: Record<string, string | number> };

export function stepMessage(step: McpDiagnosisStep): StepMessage {
  const state = step.ok ? "ok" : "failed";
  switch (step.check) {
    case "enabled":
      return { id: `enabled.${state}`, values: {} };
    case "whitelist":
      return { id: `whitelist.${state}`, values: { kind: step.narrowsOnly ? "token" : "key" } };
    case "default":
      return { id: `default.${state}`, values: { uses: step.usesDefault ? "yes" : "no", level: step.defaultAccess } };
    case "blocked":
      return { id: `blocked.${state}`, values: sourceValues(step.rule ? { kind: "rule", rule: step.rule } : null) };
    case "level":
      return {
        id: `level.${state}`,
        values: { level: step.level, reachable: step.reachable, total: step.catalogCount, ...sourceValues(step.limitedBy) },
      };
    case "allowlist":
      return { id: `allowlist.${state}`, values: { restricted: step.restricted ? "yes" : "no", allowed: step.allowed } };
    case "credentials":
      return { id: `credentials.${state}`, values: { mode: step.mode, missing: step.missing ?? "none" } };
    case "company":
      return { id: `company.${state}`, values: {} };
    case "ready":
      return { id: `ready.${state}`, values: { level: step.level, count: step.tools.length } };
  }
}

export function firstFailure(diagnosis: Pick<McpDiagnosis, "steps">): McpDiagnosisStep | null {
  return diagnosis.steps.find((step) => !step.ok) ?? null;
}

export type DiagnosisFix =
  | { kind: "grant" }
  | { kind: "edit"; rule: McpAssignmentView }
  | { kind: "connection" }
  | { kind: "keyServers" }
  | { kind: "owner" }
  | { kind: "none" };

function editable(rule: McpAssignmentView, token: boolean): boolean {
  return !(token && rule.scope === "key");
}

export function fixOf(step: McpDiagnosisStep, subject: Pick<McpDiagnosis["subject"], "kind" | "narrowsOnly">): DiagnosisFix {
  if (step.ok) return { kind: "none" };
  const token = subject.kind === "key" && subject.narrowsOnly;
  switch (step.check) {
    case "whitelist":
      return token ? { kind: "none" } : { kind: "keyServers" };
    case "default":
      return token ? { kind: "owner" } : { kind: "grant" };
    case "blocked":
      return step.rule && editable(step.rule, token) ? { kind: "edit", rule: step.rule } : { kind: token ? "owner" : "none" };
    case "level":
      if (step.limitedBy?.kind === "rule" && editable(step.limitedBy.rule, token)) return { kind: "edit", rule: step.limitedBy.rule };
      return token ? { kind: "owner" } : { kind: "grant" };
    case "credentials":
      return step.missing === "personal" || step.missing === "person_only" ? { kind: "none" } : { kind: "connection" };
    case "company":
      return { kind: "connection" };
    default:
      return { kind: "none" };
  }
}
