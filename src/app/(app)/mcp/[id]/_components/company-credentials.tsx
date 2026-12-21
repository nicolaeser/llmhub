"use client";

import { useState, useTransition } from "react";
import { Button, Card, Chip, SearchField, Spinner, Table, toast, useOverlayState } from "@heroui/react";
import { KeyRound, LogIn, Pencil, RefreshCw } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import RowCard, { RowCards, TABLE_FROM_LG } from "@/components/console/row-cards";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import type { McpCapabilities, McpServerView } from "@/types/mcp";
import { startInstallationOAuthAction, testMcpCredentialAction } from "../../_action";
import { COMPANY_TONE, companyRuleOf, companyStateOf, type CompanyState } from "../../_components/server-view";
import CompanyDialog from "./company-dialog";

const SEARCH_FROM = 6;

const USABLE: ReadonlySet<CompanyState> = new Set(["connected", "unchecked"]);

type Company = { id: string; alias: string };

export default function CompanyCredentials({
  server,
  companies,
  capabilities,
  canAssign,
  canRead,
  fallback = false,
  onChanged,
}: {
  server: McpServerView;
  companies: Company[];
  capabilities: McpCapabilities;
  canAssign: boolean;
  canRead: boolean;
  fallback?: boolean;
  onChanged: (server: McpServerView) => void;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  const showError = useErrorToast();
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<Company | null>(null);
  const [dialogKey, setDialogKey] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [, start] = useTransition();
  const dialogState = useOverlayState();
  const setsUp = (orgId: string): boolean => capabilities.setupCompany.all || capabilities.setupCompany.orgIds.includes(orgId);

  const known = new Map(companies.map((company) => [company.id, company]));
  const listed: Company[] = canRead
    ? [...companies, ...server.installations.filter((row) => !known.has(row.orgId)).map((row) => ({ id: row.orgId, alias: row.orgLabel }))]
    : companies.filter((company) => setsUp(company.id));
  const needle = query.trim().toLowerCase();
  const rows = listed.filter((company) => !needle || company.alias.toLowerCase().includes(needle));
  const connected = listed.filter((company) => USABLE.has(companyStateOf(server.installations.find((row) => row.orgId === company.id)))).length;

  function open(company: Company) {
    setEditing(company);
    setDialogKey((n) => n + 1);
    dialogState.open();
  }

  function check(company: Company) {
    setBusyId(company.id);
    start(async () => {
      const tested = await testMcpCredentialAction({ kind: "installation", serverId: server.id, orgId: company.id });
      setBusyId(null);
      if (isActionFail(tested)) {
        showError(tested.error);
        return;
      }
      onChanged({
        ...server,
        installations: server.installations.map((row) =>
          row.orgId === company.id ? { ...row, lastError: tested.connected ? "" : tested.error, checkedAt: tested.checkedAt } : row,
        ),
      });
      if (tested.connected) toast(t("server.companies.checked", { company: company.alias, count: tested.tools.length }), { variant: "success" });
      else toast.danger(t("errors.code", { code: tested.error }));
    });
  }

  function signIn(company: Company) {
    setBusyId(company.id);
    start(async () => {
      const started = await startInstallationOAuthAction({ serverId: server.id, orgId: company.id });
      if (isActionFail(started)) {
        setBusyId(null);
        showError(started.error);
        return;
      }
      window.location.assign(started.url);
    });
  }

  function stateOf(company: Company) {
    const installation = server.installations.find((row) => row.orgId === company.id) ?? null;
    return { installation, state: companyStateOf(installation) };
  }

  function status(company: Company) {
    if (!canRead) return <span className="text-sm text-muted">{t("server.companies.hidden")}</span>;
    const { installation, state } = stateOf(company);
    const when = installation?.checkedAt ? format.dateTime(new Date(installation.checkedAt), { dateStyle: "medium", timeStyle: "short" }) : "";
    return (
      <div className="min-w-0 space-y-1">
        <Chip size="sm" variant="soft" color={COMPANY_TONE[state]}>
          {t("server.companies.state", { state })}
        </Chip>
        {state === "error" && installation ? (
          <p className="text-xs break-words text-danger">{t("errors.code", { code: installation.lastError })}</p>
        ) : when ? (
          <p className="text-xs text-muted">{t("server.checkedAt", { when })}</p>
        ) : null}
      </div>
    );
  }

  function level(company: Company) {
    return (
      <span className="text-sm text-foreground">
        {t("server.companies.access", { access: companyRuleOf(server, company.id)?.access ?? "inherit" })}
      </span>
    );
  }

  function actions(company: Company) {
    if (!setsUp(company.id)) return null;
    const { installation, state } = stateOf(company);
    const busy = busyId === company.id;
    const oauthPending = canRead && installation?.authType === "oauth" && (state === "signin" || state === "expired");
    return (
      <div className="flex flex-wrap items-center justify-end gap-1">
        {installation && installation.enabled && !oauthPending && server.kind === "remote" ? (
          <Button size="sm" variant="ghost" isPending={busy} isDisabled={busyId !== null && !busy} onPress={() => check(company)}>
            {({ isPending }) => (
              <>
                {isPending ? <Spinner color="current" size="sm" /> : <RefreshCw size={14} aria-hidden />}
                {t("server.companies.check")}
              </>
            )}
          </Button>
        ) : null}
        {oauthPending ? (
          <Button size="sm" variant="secondary" isPending={busy} isDisabled={busyId !== null && !busy} onPress={() => signIn(company)}>
            {({ isPending }) => (
              <>
                {isPending ? <Spinner color="current" size="sm" /> : <LogIn size={14} aria-hidden />}
                {t("oauth.signIn", { again: state === "expired" ? "true" : "false" })}
              </>
            )}
          </Button>
        ) : canRead && state === "missing" ? (
          <Button size="sm" variant="secondary" isDisabled={busyId !== null} onPress={() => open(company)}>
            <KeyRound size={14} aria-hidden />
            {t("server.companies.setup")}
          </Button>
        ) : null}
        {!canRead || state !== "missing" ? (
          <Button
            isIconOnly
            size="sm"
            variant="ghost"
            aria-label={t("server.companies.edit", { company: company.alias })}
            isDisabled={busyId !== null}
            onPress={() => open(company)}
          >
            <Pencil size={14} aria-hidden />
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <Card>
      <Card.Header>
        <Card.Title>{t("server.companies.title", { fallback: String(fallback) })}</Card.Title>
        <Card.Description>
          {t("server.companies.description")} {canRead ? t("connections.summary", { count: connected, total: listed.length }) : ""}
        </Card.Description>
      </Card.Header>
      <Card.Content className="space-y-4">
        {listed.length === 0 ? (
          <p className="text-sm text-muted">{t("install.companyEmpty")}</p>
        ) : (
          <>
            {listed.length >= SEARCH_FROM ? (
              <SearchField value={query} onChange={setQuery} aria-label={t("server.companies.search")} className="w-full sm:max-w-xs">
                <SearchField.Group>
                  <SearchField.SearchIcon />
                  <SearchField.Input placeholder={t("server.companies.search")} />
                  <SearchField.ClearButton aria-label={tCommon("close")} />
                </SearchField.Group>
              </SearchField>
            ) : null}
            {rows.length === 0 ? (
              <p className="text-sm text-muted">{t("list.noMatches")}</p>
            ) : (
              <>
                <RowCards label={t("server.companies.title", { fallback: "false" })}>
                  {rows.map((company) => (
                    <RowCard
                      key={company.id}
                      variant="secondary"
                      title={company.alias}
                      details={[
                        { label: t("server.companies.columns", { column: "status" }), value: status(company), wide: true },
                        { label: t("server.companies.columns", { column: "access" }), value: level(company), wide: true },
                      ]}
                      actions={actions(company) ?? undefined}
                    />
                  ))}
                </RowCards>
                <Table aria-label={t("server.companies.title", { fallback: "false" })} className={TABLE_FROM_LG}>
                  <Table.ScrollContainer>
                    <Table.Content aria-label={t("server.companies.title", { fallback: "false" })}>
                      <Table.Header>
                        <Table.Column isRowHeader>{t("server.companies.columns", { column: "company" })}</Table.Column>
                        <Table.Column>{t("server.companies.columns", { column: "status" })}</Table.Column>
                        <Table.Column>{t("server.companies.columns", { column: "access" })}</Table.Column>
                        <Table.Column>
                          <span className="sr-only">{tCommon("actions")}</span>
                        </Table.Column>
                      </Table.Header>
                      <Table.Body>
                        {rows.map((company) => (
                          <Table.Row key={company.id} id={company.id}>
                            <Table.Cell>
                              <span className="text-sm font-medium break-words text-foreground">{company.alias}</span>
                            </Table.Cell>
                            <Table.Cell>{status(company)}</Table.Cell>
                            <Table.Cell>{level(company)}</Table.Cell>
                            <Table.Cell>{actions(company)}</Table.Cell>
                          </Table.Row>
                        ))}
                      </Table.Body>
                    </Table.Content>
                  </Table.ScrollContainer>
                </Table>
              </>
            )}
          </>
        )}
      </Card.Content>
      {editing ? (
        <CompanyDialog
          key={`company-${dialogKey}`}
          state={dialogState}
          server={server}
          company={editing}
          canAssign={canAssign}
          onSaved={onChanged}
        />
      ) : null}
    </Card>
  );
}
