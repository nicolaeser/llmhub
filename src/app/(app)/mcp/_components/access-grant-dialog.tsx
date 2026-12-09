"use client";

import { useState } from "react";
import { Alert, Card, Chip, Disclosure, Separator, type useOverlayState } from "@heroui/react";
import { Share2 } from "lucide-react";
import { useTranslations } from "next-intl";
import ChoiceCards from "@/components/console/choice-cards";
import FormDialog from "@/components/console/form-dialog";
import ToolAccessList from "@/components/mcp/tool-access-list";
import { ceilingOf, levelRank, RULE_SCOPE_ORDER } from "@/lib/mcp/resolve";
import type { McpAccessGrant, McpAccessLevel, McpAssignmentView, McpRuleScope, McpTargetOptions } from "@/types/mcp";
import { useAccessText } from "./access-text";
import {
  ancestorRules,
  catalogTools,
  explainRule,
  GRANT_LEVELS,
  grantModeOf,
  levelCounts,
  newRule,
  optionOf,
  ruleKey,
  upsertRule,
  type AccessPolicy,
  type GrantMode,
} from "./access-view";
import TargetPicker, { type TargetGroup } from "./target-picker";

const MODES = ["level", "only", "inherit"] as const satisfies readonly GrantMode[];

type Draft = { mode: GrantMode; level: McpAccessLevel; extraTools: string[]; blockedTools: string[] };

function draftOf(rule: McpAssignmentView | null): Draft {
  if (!rule) return { mode: "level", level: "read", extraTools: [], blockedTools: [] };
  const mode = grantModeOf(rule);
  return {
    mode,
    level: rule.access === "inherit" ? "read" : rule.access,
    extraTools: rule.extraTools,
    blockedTools: rule.blockedTools,
  };
}

function grantOf(draft: Draft): McpAccessGrant {
  if (draft.mode === "only") return { access: "none", extraTools: draft.extraTools, blockedTools: [] };
  if (draft.mode === "inherit") return { access: "inherit", extraTools: [], blockedTools: draft.blockedTools };
  if (draft.level === "none") return { access: "none", extraTools: [], blockedTools: [] };
  return { access: draft.level, extraTools: draft.level === "all" ? [] : draft.extraTools, blockedTools: draft.blockedTools };
}

function parseTarget(value: string): { scope: McpRuleScope; id: string } | null {
  const index = value.indexOf(":");
  if (index < 0) return null;
  const scope = RULE_SCOPE_ORDER.find((item) => item === value.slice(0, index));
  return scope ? { scope, id: value.slice(index + 1) } : null;
}

export function targetGroups(options: McpTargetOptions, scopeLabel: (scope: McpRuleScope) => string, companyOf: (orgId: string) => string): TargetGroup[] {
  return RULE_SCOPE_ORDER.map((scope) => ({
    id: scope,
    label: scopeLabel(scope),
    items: options[scope].map((option) => ({
      id: ruleKey({ scope, id: option.id }),
      label: option.label,
      detail: scope === "org" ? "" : companyOf(option.orgId) || option.detail,
    })),
  }));
}

export default function AccessGrantDialog({
  state,
  serverName,
  policy,
  rules,
  options,
  editing,
  initialTarget,
  companyOf,
  inCompany,
  pending,
  onSave,
}: {
  state: ReturnType<typeof useOverlayState>;
  serverName: string;
  policy: AccessPolicy;
  rules: McpAssignmentView[];
  options: McpTargetOptions;
  editing: McpAssignmentView | null;
  initialTarget: string;
  companyOf: (orgId: string) => string;
  inCompany: boolean;
  pending: boolean;
  onSave: (rule: McpAssignmentView, close: () => void) => void;
}) {
  const t = useTranslations("McpAccess.grant");
  const text = useAccessText();
  const [target, setTarget] = useState(editing ? ruleKey(editing) : initialTarget);
  const [draft, setDraft] = useState<Draft>(() => draftOf(editing));
  const picked = parseTarget(target);
  const option = picked ? optionOf(options, picked) : null;
  const taken = !editing && picked ? rules.some((rule) => ruleKey(rule) === target) : false;
  const grant = grantOf(draft);
  const counts = levelCounts(policy);
  const tools = catalogTools(policy);
  const base = option && picked ? newRule(picked.scope, option, grant.access) : editing;
  const rule = base ? { ...base, ...grant } : null;
  const above = rule ? ancestorRules(rule, rules, options) : [];
  const ceiling = ceilingOf(policy, above);
  const capped =
    grant.access !== "inherit" && grant.access !== "none" && ceiling.level && levelRank(grant.access) > levelRank(ceiling.level)
      ? ceiling
      : null;
  const preview = rule && option ? explainRule(policy, upsertRule(rules, rule), rule, option).result : null;
  const valid = Boolean(rule) && (draft.mode !== "only" || draft.extraTools.length > 0);

  function patch(change: Partial<Draft>) {
    setDraft((current) => ({ ...current, ...change }));
  }

  function previewLine(): string {
    if (!preview) return "";
    if (preview.state === "granted") return t("preview", { result: text.result(preview) });
    return preview.state === "blocked" ? t("previewBlocked") : t("previewNone");
  }

  function submit(close: () => void) {
    if (rule && valid) onSave(rule, close);
  }

  return (
    <FormDialog
      state={state}
      size="lg"
      icon={Share2}
      title={t("title", { edit: editing ? "yes" : "no", label: editing?.label ?? "", name: serverName })}
      description={t("description")}
      submitLabel={t("submit", { edit: editing ? "yes" : "no" })}
      pending={pending}
      isSubmitDisabled={!valid}
      onSubmit={submit}
    >
      {editing ? (
        <Card variant="secondary" className="gap-1">
          <span className="text-xs text-muted">{t("targetFixed")}</span>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium break-words text-foreground">{editing.label}</span>
            <Chip size="sm" variant="soft">
              {text.scope(editing.scope)}
            </Chip>
          </div>
        </Card>
      ) : (
        <div className="space-y-2">
          <TargetPicker
            label={t("target")}
            placeholder={t("targetPlaceholder")}
            description={t("targetHint", { company: inCompany ? "yes" : "no" })}
            groups={targetGroups(options, text.scope, companyOf)}
            value={target}
            onChange={setTarget}
            isDisabled={pending}
            isRequired
          />
          {taken ? <p className="text-xs text-warning">{t("taken")}</p> : null}
        </div>
      )}
      {draft.mode === "level" ? (
        <ChoiceCards
          label={t("level")}
          value={draft.level}
          columns={2}
          options={GRANT_LEVELS.map((level) => ({
            id: level,
            label: text.level(level),
            hint:
              level === "none"
                ? t("levelHint", { level })
                : t("levelOption", { hint: t("levelHint", { level }), count: t("levelCount", { count: counts[level] }) }),
          }))}
          onChange={(level) => patch({ level, extraTools: level === "all" || level === "none" ? [] : draft.extraTools })}
          isDisabled={pending}
        />
      ) : (
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">{t("level")}</p>
          <p className="text-sm text-muted">{t("modeSet", { mode: draft.mode })}</p>
        </div>
      )}
      {capped?.limitedBy ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>
              {t("capped", { level: text.level(capped.level ?? "none"), source: text.source(capped.limitedBy) })}
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {preview ? <p className="text-sm text-muted">{previewLine()}</p> : null}
      <Disclosure defaultExpanded={draft.mode !== "level" || draft.extraTools.length + draft.blockedTools.length > 0}>
        <Disclosure.Heading>
          <Disclosure.Trigger className="flex w-full items-center justify-between gap-2 py-1 text-left">
            <span className="min-w-0">
              <span className="block text-sm font-medium text-foreground">{t("advanced")}</span>
              <span className="block text-xs text-muted">{t("advancedHint")}</span>
            </span>
            <Disclosure.Indicator />
          </Disclosure.Trigger>
        </Disclosure.Heading>
        <Disclosure.Content>
          <Disclosure.Body className="space-y-4 pt-3">
            <ChoiceCards
              label={t("mode")}
              value={draft.mode}
              options={MODES.map((mode) => ({ id: mode, label: t("modeOption", { mode }), hint: t("modeHint", { mode }) }))}
              onChange={(mode) => patch({ mode, extraTools: [], blockedTools: mode === "only" ? [] : draft.blockedTools })}
              isDisabled={pending}
            />
            {draft.mode === "level" && draft.level === "none" ? null : (
              <>
                <Separator />
                <ToolAccessList
                  tools={tools}
                  grant={grant}
                  ceiling={draft.mode === "only" ? null : ceiling}
                  onChange={(next) => patch(next)}
                  isDisabled={pending}
                />
                {draft.mode === "only" && draft.extraTools.length === 0 ? (
                  <p className="text-xs text-warning">{t("onlyEmpty")}</p>
                ) : null}
              </>
            )}
          </Disclosure.Body>
        </Disclosure.Content>
      </Disclosure>
    </FormDialog>
  );
}
