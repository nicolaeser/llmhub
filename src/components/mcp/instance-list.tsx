"use client";

import { useEffect, useState, useTransition, type ReactNode } from "react";
import { Button, Chip, Dropdown, Spinner, Table, toast, useOverlayState } from "@heroui/react";
import { KeyRound, LogIn, LogOut, MoreHorizontal, Pencil, PlugZap, RefreshCw, Trash2, type LucideIcon } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import ConfirmDialog from "@/components/console/confirm-dialog";
import CopyButton from "@/components/console/copy-button";
import RowCard, { RowCards, TABLE_FROM_LG } from "@/components/console/row-cards";
import { useErrorToast } from "@/components/console/use-error-toast";
import { useOrigin } from "@/lib/hooks/use-origin";
import { mcpInstanceEndpointPath } from "@/lib/mcp/endpoint-paths";
import { isActionFail } from "@/lib/http/action-result";
import type { McpInstanceView, McpServerView } from "@/types/mcp";
import {
  deleteMcpInstanceAction,
  disconnectInstanceOAuthAction,
  refreshToolsFromInstanceAction,
  startInstanceOAuthAction,
  testMcpInstanceAction,
} from "@/app/(app)/mcp/_action";
import type { InstanceServer } from "./instance-dialog";
import {
  INSTANCE_PERSONAL_TONE,
  INSTANCE_TONE,
  instancePersonalStateOf,
  instanceStateOf,
  instanceTestable,
  withTest,
} from "./instance-view";

type MenuAction = "test" | "tools" | "edit" | "personal" | "signout" | "delete";

const ICONS: Record<MenuAction, LucideIcon> = {
  test: PlugZap,
  tools: RefreshCw,
  edit: Pencil,
  personal: KeyRound,
  signout: LogOut,
  delete: Trash2,
};

export default function InstanceList({
  server,
  instances,
  showScope = true,
  personal = false,
  label,
  focusId = null,
  onChanged,
  onDeleted,
  onEdit,
  onPersonal,
  onServerChanged,
}: {
  server: InstanceServer;
  instances: readonly McpInstanceView[];
  showScope?: boolean;
  personal?: boolean;
  label: string;
  focusId?: string | null;
  onChanged: (instance: McpInstanceView) => void;
  onDeleted: (id: string) => void;
  onEdit: (instance: McpInstanceView) => void;
  onPersonal?: (instance: McpInstanceView) => void;
  onServerChanged?: (server: McpServerView) => void;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  const origin = useOrigin();
  const showError = useErrorToast();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<McpInstanceView | null>(null);
  const [, start] = useTransition();
  const deleteState = useOverlayState();
  const focused = focusId && instances.some((instance) => instance.id === focusId) ? focusId : null;

  useEffect(() => {
    if (!focused) return;
    const shown = [...document.querySelectorAll<HTMLElement>(`[data-mcp-instance="${CSS.escape(focused)}"]`)].find(
      (element) => element.getClientRects().length > 0,
    );
    shown?.scrollIntoView({ block: "center" });
  }, [focused]);

  function test(instance: McpInstanceView) {
    setBusyId(instance.id);
    start(async () => {
      const tested = await testMcpInstanceAction({ serverId: server.id, instanceId: instance.id });
      setBusyId(null);
      if (isActionFail(tested)) {
        showError(tested.error);
        return;
      }
      onChanged(withTest(instance, tested));
      if (tested.connected) toast(t("instances.tested", { name: instance.name, count: tested.tools.length }), { variant: "success" });
      else toast.danger(t("errors.code", { code: tested.error }));
    });
  }

  function refreshTools(instance: McpInstanceView) {
    setBusyId(instance.id);
    start(async () => {
      const refreshed = await refreshToolsFromInstanceAction({ serverId: server.id, instanceId: instance.id });
      setBusyId(null);
      if (isActionFail(refreshed)) {
        showError(refreshed.error);
        return;
      }
      onChanged(withTest(instance, refreshed.test));
      onServerChanged?.(refreshed.server);
      if (refreshed.test.connected) {
        toast(t("instances.toolsRefreshed", { name: instance.name, count: refreshed.test.tools.length }), { variant: "success" });
      } else toast.danger(t("errors.code", { code: refreshed.test.error }));
    });
  }

  function signIn(instance: McpInstanceView) {
    setBusyId(instance.id);
    start(async () => {
      const started = await startInstanceOAuthAction({ serverId: server.id, instanceId: instance.id });
      if (isActionFail(started)) {
        setBusyId(null);
        showError(started.error);
        return;
      }
      window.location.assign(started.url);
    });
  }

  function signOut(instance: McpInstanceView) {
    setBusyId(instance.id);
    start(async () => {
      const done = await disconnectInstanceOAuthAction({ serverId: server.id, instanceId: instance.id });
      setBusyId(null);
      if (isActionFail(done)) {
        showError(done.error);
        return;
      }
      onChanged({ ...instance, oauth: null });
      toast(t("oauth.signedOut"), { variant: "success" });
    });
  }

  function remove() {
    const target = removing;
    if (!target) return;
    setBusyId(target.id);
    start(async () => {
      const done = await deleteMcpInstanceAction({ serverId: server.id, instanceId: target.id });
      setBusyId(null);
      if (isActionFail(done)) {
        showError(done.error);
        return;
      }
      deleteState.close();
      setRemoving(null);
      onDeleted(done.instanceId);
      toast(t("instances.deleted", { name: target.name }), { variant: "success" });
    });
  }

  function menuActions(instance: McpInstanceView): MenuAction[] {
    const testable = instance.canEdit && instance.enabled && server.enabled && instanceTestable(server);
    return [
      ...(testable ? (["test"] as const) : []),
      ...(onServerChanged && instance.enabled && server.enabled && server.kind === "remote" ? (["tools"] as const) : []),
      ...(instance.canEdit ? (["edit"] as const) : []),
      ...(personal && onPersonal ? (["personal"] as const) : []),
      ...(instance.canEdit && instance.authType === "oauth" && instance.oauth ? (["signout"] as const) : []),
      ...(instance.canEdit ? (["delete"] as const) : []),
    ];
  }

  function choose(instance: McpInstanceView, action: MenuAction) {
    if (action === "test") test(instance);
    else if (action === "tools") refreshTools(instance);
    else if (action === "edit") onEdit(instance);
    else if (action === "personal") onPersonal?.(instance);
    else if (action === "signout") signOut(instance);
    else {
      setRemoving(instance);
      deleteState.open();
    }
  }

  function scopeChip(instance: McpInstanceView) {
    return (
      <Chip size="sm" variant="soft">
        {instance.orgId ? t("instances.scope.company", { company: instance.orgLabel }) : t("instances.scope.platform")}
      </Chip>
    );
  }

  function focusChip(instance: McpInstanceView) {
    return instance.id === focused ? (
      <Chip size="sm" variant="soft" color="accent">
        {t("instances.focused")}
      </Chip>
    ) : null;
  }

  function nameCell(instance: McpInstanceView) {
    return (
      <div className="min-w-0 space-y-1" data-mcp-instance={instance.id}>
        <p className="text-sm font-medium break-words text-foreground">{instance.name}</p>
        <p className="font-mono text-xs break-all text-muted">{instance.slug}</p>
        {instance.description ? <p className="text-xs break-words text-muted">{instance.description}</p> : null}
      </div>
    );
  }

  function status(instance: McpInstanceView) {
    const state = instanceStateOf(instance);
    const when = instance.checkedAt ? format.dateTime(new Date(instance.checkedAt), { dateStyle: "medium", timeStyle: "short" }) : "";
    const mine = personal ? instancePersonalStateOf(instance) : null;
    return (
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap gap-1">
          <Chip size="sm" variant="soft" color={INSTANCE_TONE[state]}>
            {t("instances.state", { state })}
          </Chip>
          {mine ? (
            <Chip size="sm" variant="soft" color={INSTANCE_PERSONAL_TONE[mine]}>
              {t("instances.mine", { state: mine })}
            </Chip>
          ) : null}
        </div>
        {state === "error" ? (
          <p className="text-xs break-words text-danger">{t("errors.code", { code: instance.lastError })}</p>
        ) : when ? (
          <p className="text-xs text-muted">{t("server.checkedAt", { when })}</p>
        ) : null}
        <p className="text-xs break-words text-muted">
          {instance.authType === "oauth"
            ? t("instances.credential.oauth", { state: instance.oauth ? instance.oauth.status : "none" })
            : t("instances.credential.static", { type: instance.authType, stored: String(instance.hasSecret) })}
        </p>
      </div>
    );
  }

  function address(instance: McpInstanceView) {
    const pinned = `${origin}${mcpInstanceEndpointPath(server.id, instance.slug)}`;
    return (
      <div className="min-w-0 space-y-1">
        <div className="flex min-w-0 items-center gap-1">
          <code className="min-w-0 font-mono text-xs break-all text-foreground">{pinned}</code>
          <CopyButton text={pinned} label={t("instances.copyPinned", { name: instance.name })} />
        </div>
        {instance.canEdit ? (
          <p className="text-xs break-all text-muted">
            {t("instances.upstream", { url: instance.baseUrl || server.url || "-", own: String(Boolean(instance.baseUrl)) })}
          </p>
        ) : null}
      </div>
    );
  }

  function primary(instance: McpInstanceView): ReactNode {
    const busy = busyId === instance.id;
    const state = instanceStateOf(instance);
    if (instance.canEdit && (state === "signin" || state === "expired") && instance.authType === "oauth") {
      return (
        <Button size="sm" variant="secondary" isPending={busy} isDisabled={busyId !== null && !busy} onPress={() => signIn(instance)}>
          {({ isPending }) => (
            <>
              {isPending ? <Spinner color="current" size="sm" /> : <LogIn size={14} aria-hidden />}
              {t("oauth.signIn", { again: state === "expired" ? "true" : "false" })}
            </>
          )}
        </Button>
      );
    }
    if (personal && onPersonal && instancePersonalStateOf(instance) !== "connected") {
      return (
        <Button size="sm" variant="secondary" isDisabled={busyId !== null} onPress={() => onPersonal(instance)}>
          <KeyRound size={14} aria-hidden />
          {t("instances.action", { action: "personal" })}
        </Button>
      );
    }
    return null;
  }

  function actions(instance: McpInstanceView) {
    const items = menuActions(instance);
    const busy = busyId === instance.id;
    const menuLabel = t("instances.menu", { name: instance.name });
    return (
      <div className="flex flex-wrap items-center justify-end gap-1">
        {primary(instance)}
        {items.length ? (
          <Dropdown>
            <Button isIconOnly size="sm" variant="ghost" isPending={busy} isDisabled={busyId !== null && !busy} aria-label={menuLabel}>
              {({ isPending }) => (isPending ? <Spinner color="current" size="sm" /> : <MoreHorizontal size={14} aria-hidden />)}
            </Button>
            <Dropdown.Popover placement="bottom end">
              <Dropdown.Menu
                aria-label={menuLabel}
                onAction={(key) => {
                  const action = items.find((item) => item === key);
                  if (action) choose(instance, action);
                }}
              >
                {items.map((action) => {
                  const Icon = ICONS[action];
                  const text = t("instances.action", { action });
                  return (
                    <Dropdown.Item key={action} id={action} textValue={text} variant={action === "delete" ? "danger" : "default"}>
                      <Icon size={14} aria-hidden />
                      {text}
                    </Dropdown.Item>
                  );
                })}
              </Dropdown.Menu>
            </Dropdown.Popover>
          </Dropdown>
        ) : null}
      </div>
    );
  }

  return (
    <>
      <RowCards label={label}>
        {instances.map((instance) => (
          <RowCard
            key={instance.id}
            variant="secondary"
            title={<span data-mcp-instance={instance.id}>{instance.name}</span>}
            description={instance.description || undefined}
            chips={
              <>
                {focusChip(instance)}
                {showScope ? scopeChip(instance) : null}
                <Chip size="sm" variant="soft">
                  <span className="font-mono">{instance.slug}</span>
                </Chip>
              </>
            }
            details={[
              { label: t("instances.columns", { column: "status" }), value: status(instance), wide: true },
              { label: t("instances.columns", { column: "address" }), value: address(instance), wide: true },
            ]}
            actions={actions(instance)}
          />
        ))}
      </RowCards>
      <Table aria-label={label} className={TABLE_FROM_LG}>
        <Table.ScrollContainer>
          <Table.Content aria-label={label}>
            <Table.Header>
              <Table.Column isRowHeader>{t("instances.columns", { column: "instance" })}</Table.Column>
              <Table.Column>{t("instances.columns", { column: "status" })}</Table.Column>
              <Table.Column>{t("instances.columns", { column: "address" })}</Table.Column>
              <Table.Column>
                <span className="sr-only">{tCommon("actions")}</span>
              </Table.Column>
            </Table.Header>
            <Table.Body>
              {instances.map((instance) => (
                <Table.Row key={instance.id} id={instance.id}>
                  <Table.Cell>
                    <div className="min-w-0 space-y-1">
                      {nameCell(instance)}
                      {showScope || instance.id === focused ? (
                        <div className="flex flex-wrap gap-1">
                          {focusChip(instance)}
                          {showScope ? scopeChip(instance) : null}
                        </div>
                      ) : null}
                    </div>
                  </Table.Cell>
                  <Table.Cell>{status(instance)}</Table.Cell>
                  <Table.Cell>{address(instance)}</Table.Cell>
                  <Table.Cell>{actions(instance)}</Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table>
      <ConfirmDialog
        state={deleteState}
        title={t("instances.deleteTitle", { name: removing?.name ?? "" })}
        description={t("instances.deleteHint")}
        confirmLabel={tCommon("delete")}
        cancelLabel={tCommon("cancel")}
        pending={removing !== null && busyId === removing.id}
        onConfirm={remove}
      />
    </>
  );
}
