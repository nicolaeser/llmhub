"use client";

import { useState, useTransition } from "react";
import { Button, Chip, Dropdown, Label, ListBox, SearchField, Select, Spinner, Table, toast, useOverlayState } from "@heroui/react";
import {
  KeyRound,
  MoreHorizontal,
  Plus,
  RotateCw,
  SearchX,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Unplug,
  type LucideIcon,
} from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import ConfirmDialog from "@/components/console/confirm-dialog";
import EmptyState from "@/components/console/empty-state";
import { LoadError, SectionLoading } from "@/components/console/page-status";
import RowCard, { RowCards, TABLE_FROM_LG } from "@/components/console/row-cards";
import { useErrorToast } from "@/components/console/use-error-toast";
import KeyMcpDialog from "@/components/keys/key-mcp-dialog";
import { useActionData } from "@/lib/hooks/use-action-data";
import { useClock } from "@/lib/hooks/use-clock";
import { isActionFail } from "@/lib/http/action-result";
import type { McpIssuedToken, McpKeyAccess, McpTokenStatus, McpTokensPage, McpTokenView } from "@/types/mcp";
import type { ActionFail } from "@/types/actions";
import type { OAuthGrantList } from "@/types/oauth";
import {
  loadConnectedAppsAction,
  loadMcpTokensAction,
  loadTokenMcpAccessAction,
  revokeConnectedAppAction,
  revokeMcpTokenAction,
  rotateMcpTokenAction,
  saveTokenMcpAccessAction,
} from "../_action";
import { CLIENT_FILTERS, clientRows, matchesClient, type ClientFilter, type ClientRow } from "./clients-view";
import type { ConnectTarget } from "./connect-target";
import type { ConnectToken } from "./connect-token";
import SectionHeading from "./section-heading";
import TokenCreateDialog from "./token-create-dialog";
import TokenQuickDialog from "./token-quick-dialog";
import TokenSecretDialog, { type ShownToken } from "./token-secret-dialog";

const SEARCH_FROM = 6;

const SHOWN_ENDPOINTS = 2;

type ClientAction = "access" | "rotate" | "revoke" | "disconnect";

const ICONS: Record<ClientAction, LucideIcon> = { access: ShieldCheck, rotate: RotateCw, revoke: Trash2, disconnect: Unplug };

const STATUS_COLORS: Record<McpTokenStatus, "success" | "warning" | "danger" | "default"> = {
  active: "success",
  paused: "warning",
  expired: "default",
  blocked: "danger",
};

type Lists = { tokens: McpTokensPage | null; apps: OAuthGrantList };

async function loadLists(withTokens: boolean): Promise<Lists | ActionFail> {
  const [tokens, apps] = await Promise.all([withTokens ? loadMcpTokensAction() : Promise.resolve(null), loadConnectedAppsAction()]);
  if (isActionFail(apps)) return apps;
  if (tokens && isActionFail(tokens)) return tokens;
  return { tokens, apps };
}

function withAccess(token: McpTokenView, access: McpKeyAccess): McpTokenView {
  const byId = new Map(access.servers.map((server) => [server.serverId, server]));
  return {
    ...token,
    servers: access.serverIds.map((serverId) => {
      const server = byId.get(serverId);
      return { serverId, name: server?.name ?? "", access: server?.rule?.access ?? "inherit" };
    }),
  };
}

export default function ClientsList({
  tokens: withTokens,
  onConnect,
}: {
  tokens: boolean;
  onConnect?: (target: ConnectTarget, token: ConnectToken) => void;
}) {
  const t = useTranslations("McpAccess");
  const tTokens = useTranslations("Mcp.tokens");
  const tSystem = useTranslations("Mcp.system");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  const now = useClock(60_000);
  const showError = useErrorToast();
  const page = useActionData(() => loadLists(withTokens));
  const { data, setData } = page;
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ClientFilter>("all");
  const [target, setTarget] = useState<ClientRow | null>(null);
  const [shown, setShown] = useState<ShownToken | null>(null);
  const [dialogKey, setDialogKey] = useState(0);
  const [busy, startBusy] = useTransition();
  const quickState = useOverlayState();
  const advancedState = useOverlayState();
  const secretState = useOverlayState();
  const accessState = useOverlayState();
  const rotateState = useOverlayState();
  const removeState = useOverlayState();

  if (!data) {
    return (
      <section className="space-y-4" aria-labelledby="mcp-clients">
        <SectionHeading id="mcp-clients" title={t("clients.title")} hint={t("clients.hint")} />
        {page.error ? <LoadError state={page} /> : <SectionLoading shape="table" rows={3} />}
      </section>
    );
  }

  const tokenPage = data.tokens;
  const apps = data.apps;
  const tokens = tokenPage?.tokens ?? [];
  const canManage = Boolean(tokenPage?.canManage);
  const forOthers = Boolean(tokenPage?.canManageOthers) || apps.canManageOthers;
  const issuesForOthers = (tokenPage?.targets.length ?? 0) > 1;
  const rows = clientRows(tokens, apps.grants);
  const kinds = new Set(rows.map((row) => row.kind));
  const visible = rows.filter((row) => matchesClient(row, filter, query));
  const tokenOf = (row: ClientRow) => tokens.find((token) => token.id === row.id) ?? null;
  const nameOf = (row: ClientRow) => row.name || t("clients.unnamed");

  function actionsFor(row: ClientRow): ClientAction[] {
    if (row.kind === "oauth") return row.own || apps.canManageOthers ? ["disconnect"] : [];
    return [
      ...(tokenPage?.canEditAccess ? (["access"] as const) : []),
      ...(canManage && (tokenPage?.canManageOthers || row.own) ? (["rotate", "revoke"] as const) : []),
    ];
  }

  function upsert(token: McpTokenView) {
    setData((current) =>
      current.tokens
        ? {
            ...current,
            tokens: {
              ...current.tokens,
              tokens: current.tokens.tokens.some((row) => row.id === token.id)
                ? current.tokens.tokens.map((row) => (row.id === token.id ? token : row))
                : [token, ...current.tokens.tokens],
            },
          }
        : current,
    );
  }

  function reveal(issued: McpIssuedToken, rotated: boolean) {
    upsert(issued.token);
    setShown({ ...issued, rotated });
    secretState.open();
  }

  function openCreate(advanced: boolean) {
    setDialogKey((n) => n + 1);
    if (advanced) advancedState.open();
    else quickState.open();
  }

  function choose(row: ClientRow, action: ClientAction) {
    setTarget(row);
    setDialogKey((n) => n + 1);
    if (action === "access") accessState.open();
    else if (action === "rotate") rotateState.open();
    else removeState.open();
  }

  function rotate() {
    if (!target) return;
    startBusy(async () => {
      const result = await rotateMcpTokenAction(target.id);
      rotateState.close();
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      reveal(result, true);
    });
  }

  function remove() {
    if (!target) return;
    const name = nameOf(target);
    startBusy(async () => {
      if (target.kind === "oauth") {
        const result = await revokeConnectedAppAction(target.id);
        removeState.close();
        if (isActionFail(result)) {
          showError(result.error);
          return;
        }
        setData((current) => ({ ...current, apps: result }));
        toast.success(t("clients.disconnected", { name }));
        return;
      }
      const result = await revokeMcpTokenAction(target.id);
      removeState.close();
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      setData((current) =>
        current.tokens
          ? { ...current, tokens: { ...current.tokens, tokens: current.tokens.tokens.filter((row) => row.id !== result.id) } }
          : current,
      );
      toast.success(t("clients.revoked", { name }));
    });
  }

  const createButtons = canManage ? (
    <>
      {issuesForOthers ? (
        <Button variant="secondary" onPress={() => openCreate(true)}>
          <SlidersHorizontal size={16} aria-hidden />
          {t("quick.advancedOpen")}
        </Button>
      ) : null}
      <Button onPress={() => openCreate(false)}>
        <Plus size={16} aria-hidden />
        {t("clients.create")}
      </Button>
    </>
  ) : null;

  const nameCell = (row: ClientRow) => (
    <div className="min-w-0 space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium break-words text-foreground">{nameOf(row)}</span>
        {row.status !== "active" ? (
          <Chip size="sm" variant="soft" color={STATUS_COLORS[row.status]}>
            {tTokens("status", { status: row.status })}
          </Chip>
        ) : null}
        {row.verified ? null : (
          <Chip size="sm" variant="soft" color="warning">
            {t("clients.unverified")}
          </Chip>
        )}
      </div>
      <p className={row.kind === "token" ? "font-mono text-xs break-all text-muted" : "text-xs break-all text-muted"}>{row.detail}</p>
    </div>
  );

  const kindChip = (row: ClientRow) => (
    <Chip size="sm" variant="soft">
      {t("kind", { kind: row.kind })}
    </Chip>
  );

  const endpoints = (row: ClientRow) => {
    const first = row.endpoints.slice(0, SHOWN_ENDPOINTS);
    const more = row.endpoints.length - first.length;
    return (
      <div className="flex flex-wrap gap-1">
        {first.map((endpoint) => (
          <Chip key={endpoint.id} size="sm" variant="soft" color={endpoint.kind === "removed" ? "warning" : "default"}>
            {endpoint.kind === "system" && row.system
              ? tSystem("chip", { count: row.system })
              : t("clients.endpoint", { kind: endpoint.kind, name: endpoint.name })}
          </Chip>
        ))}
        {more > 0 ? (
          <Chip size="sm" variant="soft">
            {t("clients.more", { count: more })}
          </Chip>
        ) : null}
      </div>
    );
  };

  const level = (row: ClientRow) => (
    <span className="text-sm">
      {row.level === null ? tCommon("none") : row.level === "mixed" ? t("clients.mixed") : t("tokenLevel", { access: row.level })}
    </span>
  );

  const lastUsed = (row: ClientRow) => (
    <span className="text-sm whitespace-nowrap">{row.lastUsedAt ? format.relativeTime(new Date(row.lastUsedAt), now) : t("clients.never")}</span>
  );

  const expires = (row: ClientRow) => (
    <span className="text-sm whitespace-nowrap">
      {row.expiresAt ? format.dateTime(new Date(row.expiresAt), "short") : t("clients.noExpiry")}
    </span>
  );

  const owner = (row: ClientRow) =>
    row.own ? null : (
      <div className="min-w-0 text-sm">
        <span className="block break-words">{t("clients.for", { kind: row.owner.kind, name: row.owner.name })}</span>
        {row.approvedBy ? (
          <span className="block text-xs break-words text-muted">{t("clients.approvedBy", { user: row.approvedBy })}</span>
        ) : null}
      </div>
    );

  const menu = (row: ClientRow) => {
    const actions = actionsFor(row);
    if (!actions.length) return null;
    const label = t("clients.menu", { name: nameOf(row) });
    return (
      <Dropdown>
        <Button isIconOnly size="sm" variant="ghost" isPending={busy && target?.key === row.key} aria-label={label}>
          {({ isPending }) => (isPending ? <Spinner color="current" size="sm" /> : <MoreHorizontal size={14} aria-hidden />)}
        </Button>
        <Dropdown.Popover placement="bottom end">
          <Dropdown.Menu
            aria-label={label}
            onAction={(key) => {
              const action = actions.find((item) => item === key);
              if (action) choose(row, action);
            }}
          >
            {actions.map((action) => {
              const Icon = ICONS[action];
              return (
                <Dropdown.Item
                  key={action}
                  id={action}
                  textValue={t("clients.action", { action })}
                  variant={action === "revoke" || action === "disconnect" ? "danger" : "default"}
                >
                  <Icon size={14} aria-hidden />
                  {t("clients.action", { action })}
                </Dropdown.Item>
              );
            })}
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
    );
  };

  const targetName = target ? nameOf(target) : "";
  const disconnecting = target?.kind === "oauth";

  return (
    <section className="space-y-4" aria-labelledby="mcp-clients">
      <SectionHeading id="mcp-clients" title={t("clients.title")} hint={t("clients.hint")} action={rows.length ? createButtons : null} />
      <LoadError state={page} />
      {rows.length === 0 ? (
        <EmptyState
          icon={KeyRound}
          title={t("clients.emptyTitle")}
          description={t("clients.empty", { create: canManage ? "yes" : "no" })}
          action={createButtons ?? undefined}
        />
      ) : (
        <>
          {rows.length >= SEARCH_FROM || kinds.size > 1 ? (
            <div className="flex flex-wrap items-end gap-3">
              {rows.length >= SEARCH_FROM ? (
                <SearchField value={query} onChange={setQuery} aria-label={t("clients.search")} className="w-full sm:max-w-xs">
                  <SearchField.Group>
                    <SearchField.SearchIcon />
                    <SearchField.Input placeholder={t("clients.search")} />
                    <SearchField.ClearButton aria-label={tCommon("close")} />
                  </SearchField.Group>
                </SearchField>
              ) : null}
              {kinds.size > 1 ? (
                <Select
                  aria-label={t("clients.filter")}
                  className="w-full sm:w-48"
                  selectedKey={filter}
                  onSelectionChange={(key) => setFilter(CLIENT_FILTERS.find((item) => item === key) ?? "all")}
                >
                  <Label className="sr-only">{t("clients.filter")}</Label>
                  <Select.Trigger>
                    <Select.Value />
                    <Select.Indicator />
                  </Select.Trigger>
                  <Select.Popover>
                    <ListBox aria-label={t("clients.filter")}>
                      {CLIENT_FILTERS.map((item) => (
                        <ListBox.Item key={item} id={item} textValue={t("clients.filterOption", { kind: item })}>
                          {t("clients.filterOption", { kind: item })}
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                      ))}
                    </ListBox>
                  </Select.Popover>
                </Select>
              ) : null}
            </div>
          ) : null}
          {visible.length === 0 ? (
            <EmptyState icon={SearchX} title={t("clients.noMatches")} description={t("clients.noMatchesHint")} />
          ) : (
            <>
              <RowCards label={t("clients.title")}>
                {visible.map((row) => (
                  <RowCard
                    key={row.key}
                    title={nameOf(row)}
                    description={row.detail}
                    aside={
                      <>
                        {kindChip(row)}
                        {menu(row)}
                      </>
                    }
                    details={[
                      { label: t("clients.columns.endpoint"), value: endpoints(row), wide: true },
                      { label: t("clients.columns.level"), value: level(row) },
                      { label: t("clients.columns.lastUsed"), value: lastUsed(row) },
                      { label: t("clients.columns.expires"), value: expires(row) },
                      ...(forOthers && !row.own ? [{ label: t("clients.columns.for"), value: owner(row) }] : []),
                    ]}
                  />
                ))}
              </RowCards>
              <Table aria-label={t("clients.title")} className={TABLE_FROM_LG}>
                <Table.ScrollContainer>
                  <Table.Content aria-label={t("clients.title")} className="min-w-4xl">
                    <Table.Header>
                      <Table.Column isRowHeader>{t("clients.columns.name")}</Table.Column>
                      <Table.Column>{t("clients.columns.kind")}</Table.Column>
                      <Table.Column>{t("clients.columns.endpoint")}</Table.Column>
                      <Table.Column>{t("clients.columns.level")}</Table.Column>
                      <Table.Column>{t("clients.columns.lastUsed")}</Table.Column>
                      <Table.Column>{t("clients.columns.expires")}</Table.Column>
                      {forOthers ? <Table.Column>{t("clients.columns.for")}</Table.Column> : null}
                      <Table.Column>
                        <span className="sr-only">{t("clients.columns.actions")}</span>
                      </Table.Column>
                    </Table.Header>
                    <Table.Body>
                      {visible.map((row) => (
                        <Table.Row key={row.key} id={row.key}>
                          <Table.Cell>{nameCell(row)}</Table.Cell>
                          <Table.Cell>{kindChip(row)}</Table.Cell>
                          <Table.Cell>
                            <div className="max-w-xs">{endpoints(row)}</div>
                          </Table.Cell>
                          <Table.Cell>{level(row)}</Table.Cell>
                          <Table.Cell>{lastUsed(row)}</Table.Cell>
                          <Table.Cell>{expires(row)}</Table.Cell>
                          {forOthers ? <Table.Cell>{owner(row)}</Table.Cell> : null}
                          <Table.Cell>
                            <div className="flex justify-end">{menu(row)}</div>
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
      {canManage && tokenPage ? (
        <>
          <TokenQuickDialog
            key={`quick-${dialogKey}`}
            state={quickState}
            onCreated={(issued) => reveal(issued, false)}
            onAdvanced={() => {
              quickState.close();
              openCreate(true);
            }}
          />
          <TokenCreateDialog
            key={`advanced-${dialogKey}`}
            state={advancedState}
            targets={tokenPage.targets}
            systemChoices={tokenPage.systemChoices}
            onCreated={(issued) => reveal(issued, false)}
          />
          <ConfirmDialog
            state={rotateState}
            status="warning"
            title={tTokens("rotate.title", { name: targetName })}
            description={tTokens("rotate.description")}
            confirmLabel={t("clients.action", { action: "rotate" })}
            cancelLabel={tCommon("cancel")}
            pending={busy}
            onConfirm={rotate}
          />
        </>
      ) : null}
      <ConfirmDialog
        state={removeState}
        status="danger"
        focusCancel
        title={t(disconnecting ? "clients.disconnectTitle" : "clients.revokeTitle", { name: targetName })}
        description={t(disconnecting ? "clients.disconnectBody" : "clients.revokeBody")}
        confirmLabel={t("clients.action", { action: disconnecting ? "disconnect" : "revoke" })}
        cancelLabel={tCommon("cancel")}
        pending={busy}
        onConfirm={remove}
      />
      <TokenSecretDialog
        state={secretState}
        shown={shown}
        onConnect={
          onConnect && shown
            ? (connectTarget) => onConnect(connectTarget, { secret: shown.secret, name: shown.token.name, created: true })
            : undefined
        }
      />
      {tokenPage?.canEditAccess ? (
        <KeyMcpDialog
          key={`access-${dialogKey}`}
          state={accessState}
          keyId={accessState.isOpen && target?.kind === "token" ? target.id : null}
          keyName={target ? nameOf(target) : ""}
          onLoad={loadTokenMcpAccessAction}
          onSave={async (input) => {
            const result = await saveTokenMcpAccessAction(input);
            const token = target ? tokenOf(target) : null;
            if (!isActionFail(result) && token) upsert(withAccess(token, result));
            return result;
          }}
        />
      ) : null}
    </section>
  );
}
