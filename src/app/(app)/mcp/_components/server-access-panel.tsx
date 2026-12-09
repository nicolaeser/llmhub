"use client";

import { useState, useTransition } from "react";
import { Alert, Button, Card, Chip, Label, ListBox, Select, Table, toast, useOverlayState } from "@heroui/react";
import { Pencil, Share2, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import ConfirmDialog from "@/components/console/confirm-dialog";
import { LoadError, SectionLoading } from "@/components/console/page-status";
import RowCard, { RowCards, TABLE_FROM_LG } from "@/components/console/row-cards";
import { useErrorToast } from "@/components/console/use-error-toast";
import { useConsoleScope } from "@/app/(app)/_components/console-scope";
import { useActionData } from "@/lib/hooks/use-action-data";
import { isActionFail } from "@/lib/http/action-result";
import { classifyTools } from "@/lib/mcp/resolve";
import type {
  McpAccessLevel,
  McpAssignmentView,
  McpCapabilities,
  McpDiagnosis,
  McpRuleScope,
  McpServerView,
  McpTargetOptions,
} from "@/types/mcp";
import { loadMcpServersAction, loadMcpTargetsAction, saveMcpAssignmentsAction } from "../_action";
import AccessDefaultDialog from "./access-default-dialog";
import AccessGrantDialog, { targetGroups } from "./access-grant-dialog";
import AccessNarrow, { useNarrowEntries, type NarrowEntry } from "./access-narrow";
import { RESULT_COLORS, useAccessText } from "./access-text";
import {
  optionOf,
  replaceCompanyRules,
  ruleKey,
  ruleRows,
  rulesOfCompany,
  upsertRule,
  withoutRule,
  type AccessPolicy,
  type DiagnosisFix,
  type RuleRow,
} from "./access-view";
import AccessWhy, { TOKEN_SUBJECT } from "./access-why";
import SectionHeading from "./section-heading";
import type { TargetGroup } from "./target-picker";

type Mode = { kind: "platform" } | { kind: "company"; orgId: string } | { kind: "pick" } | { kind: "view" };

const SUBJECT_SCOPES = ["user", "member", "project", "key"] as const satisfies readonly McpRuleScope[];

function modeOf(capabilities: McpCapabilities, company: string | null): Mode {
  if (company) {
    const sets = capabilities.setupCompany.all || capabilities.setupCompany.orgIds.includes(company);
    return sets ? { kind: "company", orgId: company } : { kind: "view" };
  }
  if (capabilities.managePlatform) return { kind: "platform" };
  return capabilities.setupCompany.all ? { kind: "pick" } : { kind: "view" };
}

function policyOf(server: McpServerView): AccessPolicy {
  return {
    defaultAccess: server.defaultAccess,
    toolsRestricted: server.toolsRestricted,
    allowedTools: server.allowedTools,
    tools: classifyTools(server.tools, server.toolActions),
  };
}

async function loadTargets(editable: boolean, orgId: string | null) {
  if (!editable) return null;
  const result = await loadMcpTargetsAction(orgId ? { orgId } : undefined);
  return isActionFail(result) ? result : { options: result.options, inCompany: Boolean(result.companyId) };
}

type Dialog = { editing: McpAssignmentView | null; target: string };

function AccessBody({
  server,
  mode,
  orgId,
  onSaved,
}: {
  server: McpServerView;
  mode: Mode;
  orgId: string | null;
  onSaved: (server: McpServerView) => void;
}) {
  const t = useTranslations("McpAccess");
  const tCommon = useTranslations("Common");
  const text = useAccessText();
  const showError = useErrorToast();
  const editable = mode.kind !== "view";
  const targets = useActionData(() => loadTargets(editable, mode.kind === "pick" ? orgId : null));
  const narrow = useNarrowEntries(server.id);
  const [dialog, setDialog] = useState<Dialog>({ editing: null, target: "" });
  const [dialogKey, setDialogKey] = useState(0);
  const [removing, setRemoving] = useState<McpAssignmentView | null>(null);
  const [subject, setSubject] = useState("");
  const [revision, setRevision] = useState(0);
  const [pending, start] = useTransition();
  const grantState = useOverlayState();
  const defaultState = useOverlayState();
  const removeState = useOverlayState();
  const options: McpTargetOptions | null = targets.data?.options ?? null;
  const inCompany = targets.data?.inCompany ?? false;
  const policy = policyOf(server);

  if (editable && !options) {
    return targets.error ? <LoadError state={targets} /> : <SectionLoading shape="table" rows={3} />;
  }

  const rules = mode.kind === "pick" && options && orgId ? rulesOfCompany(server.assignments, options, orgId) : server.assignments;
  const rows = ruleRows(policy, rules, options);
  const companies = new Map((options?.org ?? []).map((option) => [option.id, option.label]));
  const companyOf = (id: string) => (mode.kind === "platform" ? (companies.get(id) ?? "") : "");
  const entries: NarrowEntry[] = narrow.data ?? [];

  function persist(nextRules: McpAssignmentView[], nextDefault: McpAccessLevel, message: string, close: () => void) {
    start(async () => {
      const result = await saveMcpAssignmentsAction({
        serverId: server.id,
        ...(mode.kind === "pick" && orgId ? { orgId } : {}),
        defaultAccess: nextDefault,
        assignments: nextRules.map((rule) => ({
          scope: rule.scope,
          id: rule.id,
          access: rule.access,
          extraTools: rule.extraTools,
          blockedTools: rule.blockedTools,
        })),
      });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      const saved =
        mode.kind === "pick" && options && orgId
          ? { ...result.server, assignments: replaceCompanyRules(server.assignments, result.server.assignments, options, orgId) }
          : result.server;
      onSaved(saved);
      setRevision((n) => n + 1);
      toast(message, { variant: "success" });
      close();
    });
  }

  function openGrant(editing: McpAssignmentView | null, target = "") {
    setDialog({ editing, target });
    setDialogKey((n) => n + 1);
    grantState.open();
  }

  function openDefault() {
    setDialogKey((n) => n + 1);
    defaultState.open();
  }

  function askRemove(rule: McpAssignmentView) {
    setRemoving(rule);
    removeState.open();
  }

  function fix(next: DiagnosisFix, diagnosis: McpDiagnosis) {
    if (next.kind === "edit") {
      const rule = rules.find((item) => ruleKey(item) === ruleKey(next.rule));
      if (rule) return openGrant(rule);
      return openGrant(null, options && optionOf(options, next.rule) ? ruleKey(next.rule) : "");
    }
    const target = ruleKey({ scope: diagnosis.subject.kind, id: diagnosis.subject.id });
    openGrant(null, options && optionOf(options, { scope: diagnosis.subject.kind, id: diagnosis.subject.id }) ? target : "");
  }

  function check(value: string) {
    setSubject(value);
    document.getElementById("mcp-access-why")?.scrollIntoView({ block: "start" });
  }

  const subjectGroups: TargetGroup[] = options
    ? [
        ...targetGroups(options, (scope) => t("scopes", { scope }), companyOf).filter((group) =>
          SUBJECT_SCOPES.some((scope) => scope === group.id),
        ),
        {
          id: TOKEN_SUBJECT,
          label: t("scopes", { scope: "token" }),
          items: entries.flatMap((entry) => (entry.subject ? [{ id: entry.subject, label: entry.name, detail: entry.owner }] : [])),
        },
      ]
    : [];

  const targetDetail = (row: RuleRow) => {
    const company = row.rule.scope === "org" ? "" : companyOf(row.companyId);
    return company ? `${text.scope(row.rule.scope)} · ${t("panel.inCompany", { company })}` : text.scope(row.rule.scope);
  };

  const target = (row: RuleRow) => (
    <div className="min-w-0">
      <p className="text-sm font-medium break-words text-foreground">{row.rule.label}</p>
      <p className="text-xs text-muted">{targetDetail(row)}</p>
    </div>
  );

  const result = (row: RuleRow) =>
    row.result ? (
      <Chip size="sm" variant="soft" color={RESULT_COLORS[row.result.state]}>
        {text.result(row.result)}
      </Chip>
    ) : (
      <span className="text-sm text-muted">{text.result(null)}</span>
    );

  const origin = (row: RuleRow) => (
    <span className={row.origin?.kind === "capped" ? "text-sm text-warning" : "text-sm text-muted"}>{text.origin(row.origin)}</span>
  );

  const actions = (row: RuleRow) =>
    editable ? (
      <div className="flex items-center justify-end gap-1">
        <Button
          size="sm"
          variant="tertiary"
          aria-label={t("panel.editLabel", { label: row.rule.label })}
          isDisabled={pending}
          onPress={() => openGrant(row.rule)}
        >
          <Pencil size={14} aria-hidden />
          {t("panel.edit")}
        </Button>
        <Button
          isIconOnly
          size="sm"
          variant="danger-soft"
          aria-label={t("panel.removeLabel", { label: row.rule.label })}
          isDisabled={pending}
          onPress={() => askRemove(row.rule)}
        >
          <Trash2 size={14} aria-hidden />
        </Button>
      </div>
    ) : null;

  const defaultLabel = t("panel.default");
  const defaultResult = (
    <Chip size="sm" variant="soft" color={server.defaultAccess === "none" ? "default" : "success"}>
      {text.level(server.defaultAccess)}
    </Chip>
  );
  const defaultOrigin = (
    <span className="text-sm text-muted">{t("panel.defaultOrigin", { own: mode.kind === "platform" ? "yes" : "no" })}</span>
  );
  const defaultAction =
    mode.kind === "platform" ? (
      <div className="flex justify-end">
        <Button size="sm" variant="tertiary" aria-label={t("panel.editDefault")} isDisabled={pending} onPress={openDefault}>
          <Pencil size={14} aria-hidden />
          {t("panel.edit")}
        </Button>
      </div>
    ) : null;
  const defaultSummary = (
    <div className="min-w-0 space-y-0.5">
      <p className="text-sm text-foreground">{t("panel.defaultSummary", { level: server.defaultAccess })}</p>
      <p className="text-xs text-muted">{t("panel.defaultHint")}</p>
    </div>
  );

  return (
    <div className="space-y-10">
      <section className="space-y-4" aria-labelledby="mcp-access-who">
        <SectionHeading
          id="mcp-access-who"
          title={t("panel.who")}
          hint={t("panel.whoHint")}
          action={
            editable && options ? (
              <Button onPress={() => openGrant(null)} isDisabled={pending}>
                <Share2 size={16} aria-hidden />
                {t("panel.grant")}
              </Button>
            ) : null
          }
        />
        {editable ? null : (
          <Alert status="accent">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>{t("panel.readOnly")}</Alert.Description>
            </Alert.Content>
          </Alert>
        )}
        <RowCards label={t("panel.who")}>
          <RowCard
            title={defaultLabel}
            description={text.scope("default")}
            aside={defaultResult}
            details={[
              { label: t("panel.columns.rule"), value: defaultSummary, wide: true },
              { label: t("panel.columns.origin"), value: defaultOrigin },
            ]}
            actions={defaultAction}
          />
          {rows.map((row) => (
            <RowCard
              key={ruleKey(row.rule)}
              title={row.rule.label}
              description={targetDetail(row)}
              aside={result(row)}
              details={[
                { label: t("panel.columns.rule"), value: <span className="text-sm">{text.summary(row.rule)}</span>, wide: true },
                { label: t("panel.columns.origin"), value: origin(row) },
              ]}
              actions={actions(row)}
            />
          ))}
        </RowCards>
        <Table aria-label={t("panel.who")} className={TABLE_FROM_LG}>
          <Table.ScrollContainer>
            <Table.Content aria-label={t("panel.who")} className="min-w-3xl">
              <Table.Header>
                <Table.Column isRowHeader>{t("panel.columns.target")}</Table.Column>
                <Table.Column>{t("panel.columns.rule")}</Table.Column>
                <Table.Column>{t("panel.columns.result")}</Table.Column>
                <Table.Column>{t("panel.columns.origin")}</Table.Column>
                <Table.Column>
                  <span className="sr-only">{t("panel.columns.actions")}</span>
                </Table.Column>
              </Table.Header>
              <Table.Body>
                <Table.Row id="default">
                  <Table.Cell>
                    <div className="min-w-0">
                      <p className="text-sm font-medium break-words text-foreground">{defaultLabel}</p>
                      <p className="text-xs text-muted">{text.scope("default")}</p>
                    </div>
                  </Table.Cell>
                  <Table.Cell>{defaultSummary}</Table.Cell>
                  <Table.Cell>{defaultResult}</Table.Cell>
                  <Table.Cell>{defaultOrigin}</Table.Cell>
                  <Table.Cell>{defaultAction}</Table.Cell>
                </Table.Row>
                {rows.map((row) => (
                  <Table.Row key={ruleKey(row.rule)} id={ruleKey(row.rule)}>
                    <Table.Cell>{target(row)}</Table.Cell>
                    <Table.Cell>
                      <span className="text-sm">{text.summary(row.rule)}</span>
                    </Table.Cell>
                    <Table.Cell>{result(row)}</Table.Cell>
                    <Table.Cell>{origin(row)}</Table.Cell>
                    <Table.Cell>{actions(row)}</Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Content>
          </Table.ScrollContainer>
        </Table>
        {rows.length ? null : <p className="text-sm text-muted">{t("panel.empty")}</p>}
      </section>
      {editable && options ? (
        <AccessWhy
          serverId={server.id}
          serverName={server.name}
          groups={subjectGroups}
          subject={subject}
          revision={revision}
          onSubject={setSubject}
          canEdit={editable}
          onFix={fix}
        />
      ) : null}
      <AccessNarrow entries={entries} onCheck={editable && options ? check : null} />
      {editable && options ? (
        <>
          <AccessGrantDialog
            key={`grant-${dialogKey}`}
            state={grantState}
            serverName={server.name}
            policy={policy}
            rules={rules}
            options={options}
            editing={dialog.editing}
            initialTarget={dialog.target}
            companyOf={companyOf}
            inCompany={inCompany}
            pending={pending}
            onSave={(rule, close) => persist(upsertRule(rules, rule), server.defaultAccess, t("panel.saved"), close)}
          />
          <ConfirmDialog
            state={removeState}
            status="danger"
            title={t("panel.removeTitle", { label: removing?.label ?? "" })}
            description={t("panel.removeBody")}
            confirmLabel={t("panel.remove")}
            cancelLabel={tCommon("cancel")}
            pending={pending}
            onConfirm={() => {
              if (removing) persist(withoutRule(rules, removing), server.defaultAccess, t("panel.removed"), removeState.close);
            }}
          />
        </>
      ) : null}
      {mode.kind === "platform" ? (
        <AccessDefaultDialog
          key={`default-${dialogKey}`}
          state={defaultState}
          serverName={server.name}
          policy={policy}
          pending={pending}
          onSave={(level, close) => persist(rules, level, t("panel.saved"), close)}
        />
      ) : null}
    </div>
  );
}

function CompanyPicker({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const t = useTranslations("McpAccess.panel");
  const list = useActionData(async () => {
    const result = await loadMcpServersAction();
    return isActionFail(result) ? result : result.companies;
  });
  if (!list.data) return list.error ? <LoadError state={list} /> : <SectionLoading shape="details" rows={1} />;
  return (
    <Card>
      <Card.Header>
        <Card.Title>{t("companyPickTitle")}</Card.Title>
        <Card.Description>{t("companyPick")}</Card.Description>
      </Card.Header>
      <Card.Content className="max-w-md">
        <Select fullWidth selectedKey={value || null} onSelectionChange={(key) => onChange(String(key ?? ""))}>
          <Label>{t("company")}</Label>
          <Select.Trigger>
            <Select.Value />
            <Select.Indicator />
          </Select.Trigger>
          <Select.Popover>
            <ListBox aria-label={t("company")}>
              {list.data.map((company) => (
                <ListBox.Item key={company.id} id={company.id} textValue={company.alias}>
                  {company.alias}
                  <ListBox.ItemIndicator />
                </ListBox.Item>
              ))}
            </ListBox>
          </Select.Popover>
        </Select>
      </Card.Content>
    </Card>
  );
}

export default function ServerAccessPanel({
  server,
  capabilities,
  onChanged,
}: {
  server: McpServerView;
  capabilities: McpCapabilities;
  onChanged?: (server: McpServerView) => void;
}) {
  const scope = useConsoleScope();
  const company = scope.scope.kind === "company" ? scope.scope.id : null;
  const mode = modeOf(capabilities, company);
  const [view, setView] = useState(server);
  const [seen, setSeen] = useState(server);
  const [picked, setPicked] = useState("");
  if (seen !== server) {
    setSeen(server);
    setView(server);
  }

  function saved(next: McpServerView) {
    setView(next);
    onChanged?.(next);
  }

  if (mode.kind === "pick") {
    return (
      <div className="space-y-8">
        <CompanyPicker value={picked} onChange={setPicked} />
        {picked ? <AccessBody key={picked} server={view} mode={mode} orgId={picked} onSaved={saved} /> : null}
      </div>
    );
  }

  return <AccessBody server={view} mode={mode} orgId={mode.kind === "company" ? mode.orgId : company} onSaved={saved} />;
}
