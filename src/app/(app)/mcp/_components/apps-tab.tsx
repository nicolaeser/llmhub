"use client";

import { useState, useTransition } from "react";
import { Button, Chip, SearchField, Spinner, Table, toast, useOverlayState } from "@heroui/react";
import { Plug, SearchX, Unplug } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import ConfirmDialog from "@/components/console/confirm-dialog";
import EmptyState from "@/components/console/empty-state";
import { LoadError, SectionLoading } from "@/components/console/page-status";
import RowCard, { RowCards, TABLE_FROM_LG } from "@/components/console/row-cards";
import { useErrorToast } from "@/components/console/use-error-toast";
import { useActionData } from "@/lib/hooks/use-action-data";
import { useClock } from "@/lib/hooks/use-clock";
import { isActionFail } from "@/lib/http/action-result";
import type { OAuthGrantView } from "@/types/oauth";
import { loadConnectedAppsAction, revokeConnectedAppAction } from "../_action";
import SectionHeading from "./section-heading";

const SEARCH_FROM = 6;

function endpointKind(endpoint: OAuthGrantView["endpoint"]): string {
  if (!endpoint) return "removed";
  return endpoint.kind === "kb" && endpoint.storeId ? "kbOne" : endpoint.kind;
}

function matches(grant: OAuthGrantView, needle: string): boolean {
  if (!needle) return true;
  return [grant.clientName, grant.clientId, grant.userName, grant.targetName, ...grant.servers.map((server) => server.name)].some(
    (value) => value.toLowerCase().includes(needle),
  );
}

export default function AppsTab() {
  const t = useTranslations("OAuth.apps");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  const now = useClock(60_000);
  const showError = useErrorToast();
  const page = useActionData(loadConnectedAppsAction);
  const { data, setData } = page;
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState<OAuthGrantView | null>(null);
  const [busy, startBusy] = useTransition();
  const confirmState = useOverlayState();

  if (!data) {
    return (
      <section className="space-y-4" aria-labelledby="mcp-apps">
        <SectionHeading id="mcp-apps" title={t("title")} hint={t("hint")} />
        {page.error ? <LoadError state={page} /> : <SectionLoading shape="table" rows={2} />}
      </section>
    );
  }

  const needle = query.trim().toLowerCase();
  const visible = data.grants.filter((grant) => matches(grant, needle));
  const nameOf = (grant: OAuthGrantView) => grant.clientName || t("unnamed");

  function ask(grant: OAuthGrantView) {
    setTarget(grant);
    confirmState.open();
  }

  function disconnect() {
    if (!target) return;
    startBusy(async () => {
      const result = await revokeConnectedAppAction(target.id);
      confirmState.close();
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      setData(result);
      toast.success(t("disconnected", { client: nameOf(target) }));
    });
  }

  const verified = (grant: OAuthGrantView) => (
    <Chip size="sm" variant="soft" color={grant.clientVerified ? "success" : "warning"}>
      {grant.clientVerified ? t("verified") : t("unverified")}
    </Chip>
  );

  const owner = (grant: OAuthGrantView) => (
    <>
      <span className="block break-words">{t("forTarget", { kind: grant.targetKind, name: grant.targetName, user: grant.userName })}</span>
      {grant.targetKind !== "self" || grant.company ? (
        <span className="block text-xs break-words text-muted">
          {t("approvedBy", { user: grant.userName, company: grant.company, hasCompany: grant.company ? "yes" : "no" })}
        </span>
      ) : null}
    </>
  );

  const servers = (grant: OAuthGrantView) => (
    <div className="space-y-1">
      <span className="block text-xs text-muted">
        {t("endpoint", { kind: endpointKind(grant.endpoint) })}
      </span>
      <div className="flex flex-wrap gap-1">
        {grant.servers.map((server) => (
          <Chip key={server.id} size="sm" variant="soft">
            {t("access", { server: server.name, access: server.access })}
          </Chip>
        ))}
        {grant.knowledgeBases.map((base) => (
          <Chip key={base.id} size="sm" variant="soft">
            {base.name || base.id}
          </Chip>
        ))}
      </div>
    </div>
  );

  const lastUsed = (grant: OAuthGrantView) => (grant.lastUsedAt ? format.relativeTime(new Date(grant.lastUsedAt), now) : t("never"));
  const expires = (grant: OAuthGrantView) => format.dateTime(new Date(grant.expiresAt), "short");

  const action = (grant: OAuthGrantView) => (
    <Button
      size="sm"
      variant="danger-soft"
      onPress={() => ask(grant)}
      isPending={busy && target?.id === grant.id}
      aria-label={t("disconnectLabel", { client: nameOf(grant) })}
    >
      {({ isPending }) => (
        <>
          {isPending ? <Spinner size="sm" color="current" /> : <Unplug size={14} aria-hidden />}
          {t("disconnect")}
        </>
      )}
    </Button>
  );

  return (
    <section className="space-y-4" aria-labelledby="mcp-apps">
      <SectionHeading id="mcp-apps" title={t("title")} hint={t("hint")} />
      <LoadError state={page} />
      {data.grants.length === 0 ? (
        <EmptyState icon={Plug} title={t("emptyTitle")} description={t("empty")} />
      ) : (
        <>
          {data.grants.length >= SEARCH_FROM ? (
            <SearchField value={query} onChange={setQuery} aria-label={t("search")} className="w-full sm:max-w-xs">
              <SearchField.Group>
                <SearchField.SearchIcon />
                <SearchField.Input placeholder={t("search")} />
                <SearchField.ClearButton aria-label={tCommon("close")} />
              </SearchField.Group>
            </SearchField>
          ) : null}
          {visible.length === 0 ? (
            <EmptyState icon={SearchX} title={t("noMatches")} description={t("noMatchesHint")} />
          ) : (
            <>
              <RowCards label={t("title")}>
                {visible.map((grant) => (
                  <RowCard
                    key={grant.id}
                    title={nameOf(grant)}
                    description={t("connectedOn", { date: format.dateTime(new Date(grant.createdAt), "short") })}
                    aside={verified(grant)}
                    details={[
                      { label: t("columns.servers"), value: servers(grant), wide: true },
                      { label: t("columns.for"), value: owner(grant) },
                      { label: t("columns.lastUsed"), value: lastUsed(grant) },
                      { label: t("columns.expires"), value: expires(grant) },
                    ]}
                    actions={action(grant)}
                  />
                ))}
              </RowCards>
              <Table aria-label={t("title")} className={TABLE_FROM_LG}>
                <Table.ScrollContainer>
                  <Table.Content aria-label={t("title")} className="min-w-3xl">
                    <Table.Header>
                      <Table.Column isRowHeader>{t("columns.app")}</Table.Column>
                      <Table.Column>{t("columns.servers")}</Table.Column>
                      <Table.Column>{t("columns.for")}</Table.Column>
                      <Table.Column>{t("columns.lastUsed")}</Table.Column>
                      <Table.Column>{t("columns.expires")}</Table.Column>
                      <Table.Column>
                        <span className="sr-only">{tCommon("actions")}</span>
                      </Table.Column>
                    </Table.Header>
                    <Table.Body>
                      {visible.map((grant) => (
                        <Table.Row key={grant.id} id={grant.id}>
                          <Table.Cell>
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <p className="text-sm font-medium break-words text-foreground">{nameOf(grant)}</p>
                                {verified(grant)}
                              </div>
                              <p className="text-xs text-muted">
                                {t("connectedOn", { date: format.dateTime(new Date(grant.createdAt), "short") })}
                              </p>
                            </div>
                          </Table.Cell>
                          <Table.Cell>
                            <div className="max-w-xs">{servers(grant)}</div>
                          </Table.Cell>
                          <Table.Cell>
                            <div className="min-w-0 text-sm">{owner(grant)}</div>
                          </Table.Cell>
                          <Table.Cell>
                            <span className="text-sm whitespace-nowrap">{lastUsed(grant)}</span>
                          </Table.Cell>
                          <Table.Cell>
                            <span className="text-sm whitespace-nowrap">{expires(grant)}</span>
                          </Table.Cell>
                          <Table.Cell>
                            <div className="flex justify-end">{action(grant)}</div>
                          </Table.Cell>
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
      <ConfirmDialog
        state={confirmState}
        title={t("confirmTitle", { client: target ? nameOf(target) : "" })}
        description={t("confirmBody")}
        confirmLabel={t("disconnect")}
        cancelLabel={tCommon("cancel")}
        pending={busy}
        onConfirm={disconnect}
      />
    </section>
  );
}
