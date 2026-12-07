"use client";

import { useState } from "react";
import {
  Alert,
  Button,
  buttonVariants,
  Card,
  Chip,
  Label,
  ListBox,
  Select,
  Spinner,
  Table,
  toast,
} from "@heroui/react";
import { Activity, ExternalLink, ShieldAlert, ShieldCheck, ShieldX, UserRound } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import PageStatus, { LoadError, SectionLoading } from "@/components/console/page-status";
import RowCard, { RowCards, TABLE_FROM_LG } from "@/components/console/row-cards";
import StatCard from "@/components/console/stat-card";
import { useErrorToast } from "@/components/console/use-error-toast";
import { Link } from "@/i18n/routing";
import { logsHref } from "@/lib/gateway/request-logs/request-log-query";
import { useActionData } from "@/lib/hooks/use-action-data";
import { isActionFail } from "@/lib/http/action-result";
import { GUARDRAIL_STATS_WINDOWS } from "@/schemas/guardrails";
import type {
  GuardrailAction,
  GuardrailPolicy,
  GuardrailRule,
  GuardrailRuleStat,
  GuardrailStatsWindow,
  InjectionCheck,
} from "@/types/guardrails";
import { loadGuardrailStatsAction, saveGuardrailPolicyAction } from "../_action";
import { upsertRule } from "./rule-view";

function statsWindowOf(value: unknown): GuardrailStatsWindow {
  const num = Number(value);
  return GUARDRAIL_STATS_WINDOWS.find((item) => item === num) ?? 7;
}

export default function StatsTab({
  policy,
  canManage,
  onSaved,
}: {
  policy: GuardrailPolicy;
  canManage: boolean;
  onSaved: (policy: GuardrailPolicy) => void;
}) {
  const t = useTranslations("Guardrails");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  const showError = useErrorToast();
  const [days, setDays] = useState<GuardrailStatsWindow>(7);
  const [enforcing, setEnforcing] = useState<string | null>(null);
  const stats = useActionData(() => loadGuardrailStatsAction(7));
  const { data, pending } = stats;

  function selectWindow(next: GuardrailStatsWindow) {
    setDays(next);
    stats.reloadWith(() => loadGuardrailStatsAction(next));
  }

  function matchedRuleOf(row: GuardrailRuleStat): GuardrailRule | null {
    if (row.kind !== "rule") return null;
    return policy.rules.find((rule) => rule.name === row.name || rule.id === row.name) ?? null;
  }

  function currentActionOf(row: GuardrailRuleStat): GuardrailAction | null {
    if (row.kind === "rule") return matchedRuleOf(row)?.action ?? null;
    if (row.kind === "injection") {
      if (!policy.injection.enabled) return null;
      const covered =
        policy.injection.checks.length === 0 || policy.injection.checks.includes(row.name as InjectionCheck);
      return covered ? policy.injection.action : null;
    }
    if (!policy.secrets.enabled) return null;
    const covered = policy.secrets.entities.length === 0 || policy.secrets.entities.includes(row.name);
    return covered ? policy.secrets.action : null;
  }

  function ruleLabel(row: GuardrailRuleStat): string {
    if (row.kind === "injection") return t("injection.check", { check: row.name });
    if (row.kind === "secret") return t("entityLabel", { id: row.name });
    return row.name;
  }

  async function enforceRule(rule: GuardrailRule) {
    setEnforcing(rule.id);
    try {
      const result = await saveGuardrailPolicyAction({
        ...policy,
        rules: upsertRule(policy.rules, { ...rule, action: "block" }),
      });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onSaved(result.guardrails);
      toast(t("rules.enforced", { name: rule.name }), { variant: "success" });
    } finally {
      setEnforcing(null);
    }
  }

  function kindChip(kind: GuardrailRuleStat["kind"]) {
    return (
      <Chip size="sm" variant="soft" color={kind === "injection" ? "warning" : kind === "secret" ? "danger" : undefined}>
        {t("activity.kindLabel", { kind })}
      </Chip>
    );
  }

  function currentActionChip(row: GuardrailRuleStat) {
    const action = currentActionOf(row);
    if (!action) return <span className="text-xs text-muted">{t("activity.notConfigured")}</span>;
    return (
      <Chip size="sm" variant="soft" color={action === "flag" ? "warning" : "success"}>
        {t("actionLabel", { action })}
      </Chip>
    );
  }

  function ruleActions(row: GuardrailRuleStat) {
    const rule = matchedRuleOf(row);
    const canEnforce = canManage && rule !== null && rule.action === "flag";
    const href = logsHref({ guardrail: "any", guardrailHit: row.hit });
    return (
      <>
        {canEnforce ? (
          <Button
            size="sm"
            variant="secondary"
            isPending={enforcing === rule.id}
            isDisabled={enforcing !== null && enforcing !== rule.id}
            onPress={() => void enforceRule(rule)}
            aria-label={t("rules.enforceFor", { name: rule.name })}
          >
            {({ isPending }) => (
              <>
                {isPending ? <Spinner color="current" size="sm" /> : <ShieldCheck size={14} aria-hidden />}
                {t("rules.enforce")}
              </>
            )}
          </Button>
        ) : null}
        <Link href={href} className={buttonVariants({ size: "sm", variant: "ghost" })}>
          <ExternalLink size={14} aria-hidden />
          {t("activity.viewLogs")}
        </Link>
      </>
    );
  }

  if (!data) {
    return <PageStatus state={stats} stats={4} layout="table" />;
  }

  const count = (value: number) => format.number(value, "integer");
  const { totals, byRule, byPii, byModel, truncated } = data;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="max-w-2xl text-sm text-muted">{t("activity.hint")}</p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <Select
            selectedKey={String(days)}
            onSelectionChange={(key) => selectWindow(statsWindowOf(key))}
            aria-label={t("activity.range")}
            className="w-40"
          >
            <Label>{t("activity.range")}</Label>
            <Select.Trigger>
              <Select.Value />
              <Select.Indicator />
            </Select.Trigger>
            <Select.Popover>
              <ListBox aria-label={t("activity.range")}>
                {GUARDRAIL_STATS_WINDOWS.map((n) => (
                  <ListBox.Item key={String(n)} id={String(n)} textValue={t("activity.days", { n })}>
                    {t("activity.days", { n })}
                    <ListBox.ItemIndicator />
                  </ListBox.Item>
                ))}
              </ListBox>
            </Select.Popover>
          </Select>
          <Link href={logsHref({ guardrail: "any" })} className={buttonVariants({ variant: "secondary" })}>
            <ExternalLink size={14} aria-hidden />
            {t("activity.openLogs")}
          </Link>
        </div>
      </div>

      <LoadError state={stats} />

      {truncated && !pending ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{t("activity.truncated")}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label={t("activity.statHits")}
          value={pending ? null : count(totals.evaluatedWithHits)}
          icon={Activity}
          tone={totals.evaluatedWithHits ? "accent" : "neutral"}
          pending={pending}
        />
        <StatCard
          label={t("activity.statGuardrailBlocks")}
          value={pending ? null : count(totals.guardrailBlocked)}
          icon={ShieldX}
          tone={totals.guardrailBlocked ? "danger" : "neutral"}
          pending={pending}
        />
        <StatCard
          label={t("activity.statPiiBlocks")}
          value={pending ? null : count(totals.piiBlocked)}
          icon={UserRound}
          tone={totals.piiBlocked ? "danger" : "neutral"}
          pending={pending}
        />
        <StatCard
          label={t("activity.statFlagged")}
          value={pending ? null : count(totals.flaggedOnly)}
          icon={ShieldAlert}
          tone={totals.flaggedOnly ? "warning" : "neutral"}
          pending={pending}
        />
      </div>

      {pending ? (
        <SectionLoading shape="table" rows={6} />
      ) : totals.evaluatedWithHits === 0 ? (
        <EmptyState
          icon={ShieldCheck}
          title={t("activity.emptyTitle")}
          description={t("activity.emptyHint", { n: days })}
        />
      ) : (
        <div className="space-y-5">
          <Card className="gap-4">
            <Card.Header>
              <Card.Title>{t("activity.rulesTitle")}</Card.Title>
              <Card.Description>{t("activity.rulesHint")}</Card.Description>
            </Card.Header>
            <Card.Content>
              {byRule.length === 0 ? (
                <p className="text-sm text-muted">{t("activity.noRules")}</p>
              ) : (
                <>
                  <RowCards label={t("activity.rulesTitle")}>
                    {byRule.map((row) => (
                      <RowCard
                        key={row.hit}
                        variant="secondary"
                        title={ruleLabel(row)}
                        aside={kindChip(row.kind)}
                        details={[
                          { label: t("activity.columns.hits"), value: <span className="tabular-nums">{count(row.total)}</span> },
                          { label: t("activity.columns.blocked"), value: <span className="tabular-nums">{count(row.blocked)}</span> },
                          { label: t("activity.columns.flagged"), value: <span className="tabular-nums">{count(row.flagged)}</span> },
                          { label: t("activity.columns.status"), value: currentActionChip(row) },
                        ]}
                        actions={ruleActions(row)}
                      />
                    ))}
                  </RowCards>
                  <Table aria-label={t("activity.rulesTitle")} className={TABLE_FROM_LG}>
                    <Table.ScrollContainer>
                      <Table.Content aria-label={t("activity.rulesTitle")}>
                        <Table.Header>
                          <Table.Column isRowHeader>{t("activity.columns.check")}</Table.Column>
                          <Table.Column>{t("activity.columns.type")}</Table.Column>
                          <Table.Column>{t("activity.columns.hits")}</Table.Column>
                          <Table.Column>{t("activity.columns.blocked")}</Table.Column>
                          <Table.Column>{t("activity.columns.flagged")}</Table.Column>
                          <Table.Column>{t("activity.columns.status")}</Table.Column>
                          <Table.Column>{tCommon("actions")}</Table.Column>
                        </Table.Header>
                        <Table.Body>
                          {byRule.map((row) => (
                            <Table.Row key={row.hit} id={row.hit}>
                              <Table.Cell>
                                <div className="min-w-0 space-y-0.5">
                                  <p className="text-sm font-medium break-words text-foreground">{ruleLabel(row)}</p>
                                  <p className="text-xs text-muted tabular-nums">
                                    {t("activity.directionSplit", { input: row.inputHits, output: row.outputHits })}
                                  </p>
                                </div>
                              </Table.Cell>
                              <Table.Cell>{kindChip(row.kind)}</Table.Cell>
                              <Table.Cell>
                                <span className="text-sm tabular-nums">{count(row.total)}</span>
                              </Table.Cell>
                              <Table.Cell>
                                <span className="text-sm tabular-nums">{count(row.blocked)}</span>
                              </Table.Cell>
                              <Table.Cell>
                                <span className="text-sm tabular-nums">{count(row.flagged)}</span>
                              </Table.Cell>
                              <Table.Cell>{currentActionChip(row)}</Table.Cell>
                              <Table.Cell>
                                <div className="flex flex-wrap items-center gap-1">{ruleActions(row)}</div>
                              </Table.Cell>
                            </Table.Row>
                          ))}
                        </Table.Body>
                      </Table.Content>
                    </Table.ScrollContainer>
                  </Table>
                </>
              )}
            </Card.Content>
          </Card>

          <Card className="gap-4">
            <Card.Header className="flex-row flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <Card.Title>{t("activity.piiTitle")}</Card.Title>
                <Card.Description>{t("activity.piiHint")}</Card.Description>
              </div>
              {byPii.length > 0 ? (
                <Link href={logsHref({ pii: true })} className={buttonVariants({ size: "sm", variant: "secondary" })}>
                  <ExternalLink size={14} aria-hidden />
                  {t("activity.viewPiiLogs")}
                </Link>
              ) : null}
            </Card.Header>
            <Card.Content>
              {byPii.length === 0 ? (
                <p className="text-sm text-muted">{t("activity.noPii")}</p>
              ) : (
                <>
                  <RowCards label={t("activity.piiTitle")}>
                    {byPii.map((row) => (
                      <RowCard
                        key={row.entity}
                        variant="secondary"
                        title={t("entityLabel", { id: row.entity })}
                        details={[
                          { label: t("activity.columns.hits"), value: <span className="tabular-nums">{count(row.total)}</span> },
                          {
                            label: t("activity.columns.direction"),
                            value: (
                              <span className="tabular-nums">
                                {t("activity.directionSplit", { input: row.inputHits, output: row.outputHits })}
                              </span>
                            ),
                          },
                          { label: t("activity.columns.blocked"), value: <span className="tabular-nums">{count(row.blocked)}</span> },
                          {
                            label: t("activity.columns.flaggedOrMasked"),
                            value: <span className="tabular-nums">{count(row.flaggedOrMasked)}</span>,
                          },
                        ]}
                        actions={
                          <Link href={logsHref({ pii: true })} className={buttonVariants({ size: "sm", variant: "ghost" })}>
                            <ExternalLink size={14} aria-hidden />
                            {t("activity.viewLogs")}
                          </Link>
                        }
                      />
                    ))}
                  </RowCards>
                  <Table aria-label={t("activity.piiTitle")} className={TABLE_FROM_LG}>
                    <Table.ScrollContainer>
                      <Table.Content aria-label={t("activity.piiTitle")}>
                        <Table.Header>
                          <Table.Column isRowHeader>{t("activity.columns.entity")}</Table.Column>
                          <Table.Column>{t("activity.columns.hits")}</Table.Column>
                          <Table.Column>{t("activity.columns.direction")}</Table.Column>
                          <Table.Column>{t("activity.columns.blocked")}</Table.Column>
                          <Table.Column>{t("activity.columns.flaggedOrMasked")}</Table.Column>
                          <Table.Column>{tCommon("actions")}</Table.Column>
                        </Table.Header>
                        <Table.Body>
                          {byPii.map((row) => (
                            <Table.Row key={row.entity} id={row.entity}>
                              <Table.Cell>
                                <span className="text-sm font-medium break-words text-foreground">
                                  {t("entityLabel", { id: row.entity })}
                                </span>
                              </Table.Cell>
                              <Table.Cell>
                                <span className="text-sm tabular-nums">{count(row.total)}</span>
                              </Table.Cell>
                              <Table.Cell>
                                <span className="text-sm text-muted tabular-nums">
                                  {t("activity.directionSplit", { input: row.inputHits, output: row.outputHits })}
                                </span>
                              </Table.Cell>
                              <Table.Cell>
                                <span className="text-sm tabular-nums">{count(row.blocked)}</span>
                              </Table.Cell>
                              <Table.Cell>
                                <span className="text-sm tabular-nums">{count(row.flaggedOrMasked)}</span>
                              </Table.Cell>
                              <Table.Cell>
                                <Link href={logsHref({ pii: true })} className={buttonVariants({ size: "sm", variant: "ghost" })}>
                                  <ExternalLink size={14} aria-hidden />
                                  {t("activity.viewLogs")}
                                </Link>
                              </Table.Cell>
                            </Table.Row>
                          ))}
                        </Table.Body>
                      </Table.Content>
                    </Table.ScrollContainer>
                  </Table>
                </>
              )}
            </Card.Content>
          </Card>

          {byModel.length > 0 ? (
            <Card className="gap-4">
              <Card.Header>
                <Card.Title>{t("activity.modelsTitle")}</Card.Title>
                <Card.Description>{t("activity.modelsHint")}</Card.Description>
              </Card.Header>
              <Card.Content>
                <RowCards label={t("activity.modelsTitle")}>
                  {byModel.map((row) => (
                    <RowCard
                      key={row.model}
                      variant="secondary"
                      title={row.model}
                      details={[
                        { label: t("activity.columns.hits"), value: <span className="tabular-nums">{count(row.total)}</span> },
                        { label: t("activity.columns.blocked"), value: <span className="tabular-nums">{count(row.blocked)}</span> },
                        { label: t("activity.columns.flagged"), value: <span className="tabular-nums">{count(row.flagged)}</span> },
                      ]}
                      actions={
                        <Link
                          href={logsHref({ model: row.model, guardrail: "any" })}
                          className={buttonVariants({ size: "sm", variant: "ghost" })}
                        >
                          <ExternalLink size={14} aria-hidden />
                          {t("activity.viewLogs")}
                        </Link>
                      }
                    />
                  ))}
                </RowCards>
                <Table aria-label={t("activity.modelsTitle")} className={TABLE_FROM_LG}>
                  <Table.ScrollContainer>
                    <Table.Content aria-label={t("activity.modelsTitle")}>
                      <Table.Header>
                        <Table.Column isRowHeader>{t("activity.columns.model")}</Table.Column>
                        <Table.Column>{t("activity.columns.hits")}</Table.Column>
                        <Table.Column>{t("activity.columns.blocked")}</Table.Column>
                        <Table.Column>{t("activity.columns.flagged")}</Table.Column>
                        <Table.Column>{tCommon("actions")}</Table.Column>
                      </Table.Header>
                      <Table.Body>
                        {byModel.map((row) => (
                          <Table.Row key={row.model} id={row.model}>
                            <Table.Cell>
                              <span className="text-sm font-medium break-words text-foreground">{row.model}</span>
                            </Table.Cell>
                            <Table.Cell>
                              <span className="text-sm tabular-nums">{count(row.total)}</span>
                            </Table.Cell>
                            <Table.Cell>
                              <span className="text-sm tabular-nums">{count(row.blocked)}</span>
                            </Table.Cell>
                            <Table.Cell>
                              <span className="text-sm tabular-nums">{count(row.flagged)}</span>
                            </Table.Cell>
                            <Table.Cell>
                              <Link
                                href={logsHref({ model: row.model, guardrail: "any" })}
                                className={buttonVariants({ size: "sm", variant: "ghost" })}
                              >
                                <ExternalLink size={14} aria-hidden />
                                {t("activity.viewLogs")}
                              </Link>
                            </Table.Cell>
                          </Table.Row>
                        ))}
                      </Table.Body>
                    </Table.Content>
                  </Table.ScrollContainer>
                </Table>
              </Card.Content>
            </Card>
          ) : null}
        </div>
      )}
    </div>
  );
}
