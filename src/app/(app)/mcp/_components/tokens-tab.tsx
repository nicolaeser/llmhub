"use client";

import { useState, useTransition } from "react";
import { Button, Chip, Dropdown, SearchField, Spinner, Table, useOverlayState } from "@heroui/react";
import { KeyRound, MoreHorizontal, Plus, RotateCw, SearchX, ShieldCheck, Trash2, type LucideIcon } from "lucide-react";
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
import type { McpIssuedToken, McpKeyAccess, McpTokenStatus, McpTokenView } from "@/types/mcp";
import {
  loadMcpTokensAction,
  loadTokenMcpAccessAction,
  revokeMcpTokenAction,
  rotateMcpTokenAction,
  saveTokenMcpAccessAction,
} from "../_action";
import type { ConnectTarget } from "./connect-target";
import type { ConnectToken } from "./connect-token";
import SectionHeading from "./section-heading";
import TokenCreateDialog from "./token-create-dialog";
import TokenSecretDialog, { type ShownToken } from "./token-secret-dialog";

const SEARCH_FROM = 6;

type TokenAction = "access" | "rotate" | "revoke";

const ICONS: Record<TokenAction, LucideIcon> = { access: ShieldCheck, rotate: RotateCw, revoke: Trash2 };

const STATUS_COLORS: Record<McpTokenStatus, "success" | "warning" | "danger" | "default"> = {
  active: "success",
  paused: "warning",
  expired: "default",
  blocked: "danger",
};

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

function matches(token: McpTokenView, needle: string): boolean {
  if (!needle) return true;
  const names = [...token.servers.map((server) => server.name), ...token.knowledgeBases.map((base) => base.name)];
  return [token.name, token.prefix, token.owner.label, ...names].some((value) => value.toLowerCase().includes(needle));
}

export default function TokensTab({ onConnect }: { onConnect?: (target: ConnectTarget, token: ConnectToken) => void }) {
  const t = useTranslations("Mcp.tokens");
  const tAccess = useTranslations("Mcp.access");
  const tSystem = useTranslations("Mcp.system");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  const now = useClock(60_000);
  const showError = useErrorToast();
  const page = useActionData(loadMcpTokensAction);
  const { data, setData } = page;
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState<McpTokenView | null>(null);
  const [shown, setShown] = useState<ShownToken | null>(null);
  const [dialogKey, setDialogKey] = useState(0);
  const [busy, startBusy] = useTransition();
  const createState = useOverlayState();
  const secretState = useOverlayState();
  const accessState = useOverlayState();
  const rotateState = useOverlayState();
  const revokeState = useOverlayState();

  if (!data) {
    return (
      <section className="space-y-4" aria-labelledby="mcp-tokens">
        <SectionHeading id="mcp-tokens" title={t("title")} hint={t("hint")} />
        {page.error ? <LoadError state={page} /> : <SectionLoading shape="table" rows={3} />}
      </section>
    );
  }

  const { tokens, targets, systemChoices, canManage, canManageOthers, canEditAccess } = data;
  const needle = query.trim().toLowerCase();
  const visible = tokens.filter((token) => matches(token, needle));
  const actionsFor = (token: McpTokenView): TokenAction[] => [
    ...(canEditAccess ? (["access"] as const) : []),
    ...(canManage && (canManageOthers || token.owner.kind === "self") ? (["rotate", "revoke"] as const) : []),
  ];

  function upsert(token: McpTokenView) {
    setData((current) => ({
      ...current,
      tokens: current.tokens.some((row) => row.id === token.id)
        ? current.tokens.map((row) => (row.id === token.id ? token : row))
        : [token, ...current.tokens],
    }));
  }

  function reveal(issued: McpIssuedToken, rotated: boolean) {
    upsert(issued.token);
    setShown({ ...issued, rotated });
    secretState.open();
  }

  function openCreate() {
    setDialogKey((n) => n + 1);
    createState.open();
  }

  function choose(token: McpTokenView, action: TokenAction) {
    setTarget(token);
    setDialogKey((n) => n + 1);
    if (action === "access") accessState.open();
    else if (action === "rotate") rotateState.open();
    else revokeState.open();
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

  function revoke() {
    if (!target) return;
    startBusy(async () => {
      const result = await revokeMcpTokenAction(target.id);
      revokeState.close();
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      setData((current) => ({ ...current, tokens: current.tokens.filter((row) => row.id !== result.id) }));
    });
  }

  const createButton = canManage ? (
    <Button onPress={openCreate}>
      <Plus size={16} aria-hidden />
      {t("create.open")}
    </Button>
  ) : null;

  const status = (token: McpTokenView) => (
    <Chip size="sm" variant="soft" color={STATUS_COLORS[token.status]}>
      {t("status", { status: token.status })}
    </Chip>
  );

  const owner = (token: McpTokenView) => (
    <>
      <span className="block break-words">{token.owner.label || tCommon("none")}</span>
      <span className="block text-xs text-muted">{t("ownerKind", { kind: token.owner.kind })}</span>
    </>
  );

  const servers = (token: McpTokenView) => (
    <div className="flex flex-wrap gap-1">
      {token.servers.map((server) => (
        <Chip key={server.serverId} size="sm" variant="soft" color={server.name ? "default" : "warning"}>
          {server.name || t("removedServer")}
          {server.access === "inherit" ? "" : ` · ${tAccess("level", { access: server.access })}`}
        </Chip>
      ))}
      {token.knowledgeBases.map((base) => (
        <Chip key={base.id} size="sm" variant="soft" color={base.name ? "default" : "warning"}>
          {t("knowledgeChip", { name: base.name || base.id })}
        </Chip>
      ))}
      {token.systemPermissions.length ? (
        <Chip size="sm" variant="soft" color="accent">
          {tSystem("chip", { count: token.systemPermissions.length })}
        </Chip>
      ) : null}
    </div>
  );

  const lastUsed = (token: McpTokenView) =>
    token.lastUsedAt ? format.relativeTime(new Date(token.lastUsedAt), now) : t("neverUsed");

  const expires = (token: McpTokenView) =>
    token.expiresAt ? format.dateTime(new Date(token.expiresAt), "short") : t("noExpiry");

  const menu = (token: McpTokenView) => {
    const actions = actionsFor(token);
    return actions.length ? (
      <Dropdown>
        <Button isIconOnly size="sm" variant="ghost" isPending={busy && target?.id === token.id} aria-label={t("menu", { name: token.name })}>
          {({ isPending }) => (isPending ? <Spinner color="current" size="sm" /> : <MoreHorizontal size={14} aria-hidden />)}
        </Button>
        <Dropdown.Popover placement="bottom end">
          <Dropdown.Menu
            aria-label={t("menu", { name: token.name })}
            onAction={(key) => {
              const action = actions.find((item) => item === key);
              if (action) choose(token, action);
            }}
          >
            {actions.map((action) => {
              const Icon = ICONS[action];
              return (
                <Dropdown.Item
                  key={action}
                  id={action}
                  textValue={t("action", { action })}
                  variant={action === "revoke" ? "danger" : "default"}
                >
                  <Icon size={14} aria-hidden />
                  {t("action", { action })}
                </Dropdown.Item>
              );
            })}
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
    ) : null;
  };

  return (
    <section className="space-y-4" aria-labelledby="mcp-tokens">
      <SectionHeading id="mcp-tokens" title={t("title")} hint={t("hint")} action={tokens.length ? createButton : null} />
      <LoadError state={page} />
      {tokens.length === 0 ? (
        <EmptyState
          icon={KeyRound}
          title={t("emptyTitle")}
          description={t("empty", { create: canManage ? "yes" : "no" })}
          action={createButton ?? undefined}
        />
      ) : (
        <>
          {tokens.length >= SEARCH_FROM ? (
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
                {visible.map((token) => (
                  <RowCard
                    key={token.id}
                    title={token.name}
                    description={<span className="font-mono text-xs">{token.prefix}…</span>}
                    aside={
                      <>
                        {status(token)}
                        {menu(token)}
                      </>
                    }
                    details={[
                      { label: t("columns.servers"), value: servers(token), wide: true },
                      { label: t("columns.owner"), value: owner(token) },
                      { label: t("columns.lastUsed"), value: lastUsed(token) },
                      { label: t("columns.expires"), value: expires(token) },
                    ]}
                  />
                ))}
              </RowCards>
              <Table aria-label={t("title")} className={TABLE_FROM_LG}>
                <Table.ScrollContainer>
                  <Table.Content aria-label={t("title")} className="min-w-3xl">
                    <Table.Header>
                      <Table.Column isRowHeader>{t("columns.token")}</Table.Column>
                      <Table.Column>{t("columns.servers")}</Table.Column>
                      <Table.Column>{t("columns.owner")}</Table.Column>
                      <Table.Column>{t("columns.lastUsed")}</Table.Column>
                      <Table.Column>{t("columns.expires")}</Table.Column>
                      <Table.Column>{tCommon("status")}</Table.Column>
                      <Table.Column>
                        <span className="sr-only">{tCommon("actions")}</span>
                      </Table.Column>
                    </Table.Header>
                    <Table.Body>
                      {visible.map((token) => (
                        <Table.Row key={token.id} id={token.id}>
                          <Table.Cell>
                            <div className="min-w-0">
                              <p className="text-sm font-medium break-words text-foreground">{token.name}</p>
                              <p className="font-mono text-xs text-muted">{token.prefix}…</p>
                            </div>
                          </Table.Cell>
                          <Table.Cell>
                            <div className="max-w-xs">{servers(token)}</div>
                          </Table.Cell>
                          <Table.Cell>
                            <div className="min-w-0 text-sm">{owner(token)}</div>
                          </Table.Cell>
                          <Table.Cell>
                            <span className="text-sm whitespace-nowrap">{lastUsed(token)}</span>
                          </Table.Cell>
                          <Table.Cell>
                            <span className="text-sm whitespace-nowrap">{expires(token)}</span>
                          </Table.Cell>
                          <Table.Cell>{status(token)}</Table.Cell>
                          <Table.Cell>
                            <div className="flex justify-end">{menu(token)}</div>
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
      {canManage ? (
        <>
          <TokenCreateDialog
            key={`create-${dialogKey}`}
            state={createState}
            targets={targets}
            systemChoices={systemChoices}
            onCreated={(issued) => reveal(issued, false)}
          />
          <ConfirmDialog
            state={rotateState}
            status="warning"
            title={t("rotate.title", { name: target?.name ?? "" })}
            description={t("rotate.description")}
            confirmLabel={t("action", { action: "rotate" })}
            cancelLabel={tCommon("cancel")}
            pending={busy}
            onConfirm={rotate}
          />
          <ConfirmDialog
            state={revokeState}
            status="danger"
            focusCancel
            title={t("revoke.title", { name: target?.name ?? "" })}
            description={t("revoke.description")}
            confirmLabel={t("action", { action: "revoke" })}
            cancelLabel={tCommon("cancel")}
            pending={busy}
            onConfirm={revoke}
          />
        </>
      ) : null}
      <TokenSecretDialog
        state={secretState}
        shown={shown}
        onConnect={
          onConnect && shown
            ? (target) => onConnect(target, { secret: shown.secret, name: shown.token.name, created: true })
            : undefined
        }
      />
      {canEditAccess ? (
        <KeyMcpDialog
          key={`access-${dialogKey}`}
          state={accessState}
          keyId={accessState.isOpen ? (target?.id ?? null) : null}
          keyName={target?.name ?? ""}
          onLoad={loadTokenMcpAccessAction}
          onSave={async (input) => {
            const result = await saveTokenMcpAccessAction(input);
            if (!isActionFail(result) && target) upsert(withAccess(target, result));
            return result;
          }}
        />
      ) : null}
    </section>
  );
}
