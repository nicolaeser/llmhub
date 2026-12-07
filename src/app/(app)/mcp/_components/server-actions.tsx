"use client";

import { useTransition } from "react";
import { Button, Dropdown, Spinner, toast, useOverlayState, Tooltip } from "@heroui/react";
import {
  KeyRound,
  LogIn,
  LogOut,
  MoreHorizontal,
  Pencil,
  PlugZap,
  Power,
  RefreshCw,
  Shield,
  Trash2,
  UserRound,
  Users,
  type LucideIcon,
} from "lucide-react";
import { useTranslations } from "next-intl";
import ConfirmDialog from "@/components/console/confirm-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { setSearchParams } from "@/lib/hooks/use-search-param";
import { isActionFail } from "@/lib/http/action-result";
import type { McpServerView } from "@/types/mcp";
import {
  deleteMcpServerAction,
  disconnectMcpOAuthAction,
  refreshMcpServerAction,
  setMcpServerEnabledAction,
  startMcpOAuthAction,
} from "../_action";
import { connectParams } from "./connect-target";
import { companyConnected, personalStateOf } from "./server-view";

export type ServerFlags = {
  canManage: boolean;
  canInstall: boolean;
  canAssign: boolean;
  canRead: boolean;
  canConnectPersonal: boolean;
  companyId: string | null;
};

export type ServerHandlers = {
  onEdit: (server: McpServerView) => void;
  onAccess: (server: McpServerView) => void;
  onPermissions: (server: McpServerView) => void;
  onInstall: (server: McpServerView) => void;
  onPersonal: (server: McpServerView) => void;
  onChanged: (server: McpServerView) => void;
  onDeleted: (id: string) => void;
};

type MenuAction =
  | "personal"
  | "edit"
  | "access"
  | "permissions"
  | "install"
  | "reload"
  | "signin"
  | "signout"
  | "toggle"
  | "delete";

const ICONS: Record<MenuAction, LucideIcon> = {
  personal: UserRound,
  edit: Pencil,
  access: Users,
  permissions: Shield,
  install: KeyRound,
  reload: RefreshCw,
  signin: LogIn,
  signout: LogOut,
  toggle: Power,
  delete: Trash2,
};

export default function ServerActions({
  server,
  flags,
  handlers,
}: {
  server: McpServerView;
  flags: ServerFlags;
  handlers: ServerHandlers;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const showError = useErrorToast();
  const [busy, start] = useTransition();
  const [signingIn, startSignIn] = useTransition();
  const deleteState = useOverlayState();
  const signOutState = useOverlayState();
  const { canManage, canInstall, canAssign, canConnectPersonal, companyId } = flags;
  const browserSignIn = server.authType === "oauth" && server.oauthGrant === "authorization_code";
  const usesSharedOAuth =
    browserSignIn &&
    (server.credentialMode === "shared" ||
      (server.credentialMode === "person" && server.credentialFallback === "shared"));
  const signedIn = server.oauth?.status === "active";
  const personalMode = server.credentialMode === "person";
  const personalState = personalStateOf(server);
  const canUsePersonal = Boolean(canConnectPersonal && personalMode && server.enabled);
  const needsPersonal = Boolean(canUsePersonal && personalState && personalState !== "connected");
  const companyMode =
    server.credentialMode === "company" ||
    (personalMode && server.credentialFallback === "company");
  const canConnect = canInstall && server.kind !== "media" && server.kind !== "knowledge" && (server.template || companyMode || canManage);
  const needsSignIn = canManage && usesSharedOAuth && !signedIn;
  const needsScope = canManage && usesSharedOAuth && signedIn && Boolean(server.oauth?.needsScope);
  const needsKey = Boolean(canConnect && companyId && companyMode && !companyConnected(server, companyId));

  const actions: MenuAction[] = [
    ...(canUsePersonal && !needsPersonal ? (["personal"] as const) : []),
    ...(canManage ? (["edit"] as const) : []),
    ...(canAssign ? (["access"] as const) : []),
    ...(canManage ? (["permissions"] as const) : []),
    ...(canConnect && !needsKey ? (["install"] as const) : []),
    ...(canManage && server.kind === "remote" && server.enabled ? (["reload"] as const) : []),
    ...(canManage && usesSharedOAuth && signedIn ? (["signin", "signout"] as const) : []),
    ...(canManage ? (["toggle", "delete"] as const) : []),
  ];

  function signIn() {
    startSignIn(async () => {
      const result = await startMcpOAuthAction(server.id);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      window.location.assign(result.url);
    });
  }

  function toggle() {
    start(async () => {
      const result = await setMcpServerEnabledAction({ id: server.id, enabled: !server.enabled });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      handlers.onChanged(result.server);
      toast(t("list.toggled", { enabled: String(result.server.enabled) }), { variant: "success" });
    });
  }

  function reload() {
    start(async () => {
      const result = await refreshMcpServerAction(server.id);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      handlers.onChanged(result.server);
      if (result.server.lastError) toast.danger(t("errors.code", { code: result.server.lastError }));
      else toast(t("card.reloaded", { count: result.server.tools.length }), { variant: "success" });
    });
  }

  function signOut() {
    start(async () => {
      const result = await disconnectMcpOAuthAction(server.id);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      handlers.onChanged(result.server);
      toast(t("oauth.signedOut"), { variant: "success" });
    });
  }

  function remove() {
    start(async () => {
      const result = await deleteMcpServerAction(server.id);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      handlers.onDeleted(result.id);
      toast(t("form.deleted"), { variant: "success" });
    });
  }

  function choose(action: MenuAction) {
    if (action === "personal") handlers.onPersonal(server);
    else if (action === "edit") handlers.onEdit(server);
    else if (action === "access") handlers.onAccess(server);
    else if (action === "permissions") handlers.onPermissions(server);
    else if (action === "install") handlers.onInstall(server);
    else if (action === "reload") reload();
    else if (action === "signin") signIn();
    else if (action === "signout") signOutState.open();
    else if (action === "toggle") toggle();
    else deleteState.open();
  }

  function label(action: MenuAction): string {
    return t("list.menuItem", {
      action: action === "toggle" ? (server.enabled ? "disable" : "enable") : action,
      company: String(Boolean(companyId)),
    });
  }

  return (
    <div className="flex flex-wrap items-center justify-end gap-1">
      {needsPersonal && personalState ? (
        <Button size="sm" variant="secondary" onPress={() => handlers.onPersonal(server)}>
          {browserSignIn ? <LogIn size={14} aria-hidden /> : <KeyRound size={14} aria-hidden />}
          {t("personal.action", { state: personalState, auth: browserSignIn ? "oauth" : "static" })}
        </Button>
      ) : null}
      {needsSignIn ? (
        <Button size="sm" variant="secondary" isPending={signingIn} isDisabled={!server.enabled} onPress={signIn}>
          {({ isPending }) => (
            <>
              {isPending ? <Spinner color="current" size="sm" /> : <LogIn size={14} aria-hidden />}
              {t("oauth.signIn", { again: "false" })}
            </>
          )}
        </Button>
      ) : null}
      {needsScope ? (
        <Tooltip delay={0} closeDelay={0}>
          <Button size="sm" variant="secondary" isPending={signingIn} isDisabled={!server.enabled} onPress={signIn}>
            {({ isPending }) => (
              <>
                {isPending ? <Spinner color="current" size="sm" /> : <LogIn size={14} aria-hidden />}
                {t("oauth.signIn", { again: "more" })}
              </>
            )}
          </Button>
          <Tooltip.Content>{t("oauth.needsScope", { scope: server.oauth?.needsScope ?? "" })}</Tooltip.Content>
        </Tooltip>
      ) : null}
      {needsKey ? (
        <Button size="sm" variant="secondary" onPress={() => handlers.onInstall(server)}>
          <KeyRound size={14} aria-hidden />
          {t("list.connectKey")}
        </Button>
      ) : null}
      {server.enabled ? (
        <Button
          size="sm"
          variant="secondary"
          aria-label={t("list.connectLabel", { name: server.name })}
          onPress={() => setSearchParams(connectParams({ kind: "server", serverId: server.id }))}
        >
          <PlugZap size={14} aria-hidden />
          {t("list.connect")}
        </Button>
      ) : null}
      {actions.length ? (
        <Dropdown>
          <Button
            isIconOnly
            size="sm"
            variant="ghost"
            isPending={busy}
            aria-label={t("list.menu", { name: server.name })}
          >
            {({ isPending }) =>
              isPending ? <Spinner color="current" size="sm" /> : <MoreHorizontal size={14} aria-hidden />
            }
          </Button>
          <Dropdown.Popover placement="bottom end">
            <Dropdown.Menu
              aria-label={t("list.menu", { name: server.name })}
              onAction={(key) => {
                const action = actions.find((item) => item === key);
                if (action) choose(action);
              }}
            >
              {actions.map((action) => {
                const Icon = ICONS[action];
                return (
                  <Dropdown.Item
                    key={action}
                    id={action}
                    textValue={label(action)}
                    variant={action === "delete" ? "danger" : "default"}
                  >
                    <Icon size={14} aria-hidden />
                    {label(action)}
                  </Dropdown.Item>
                );
              })}
            </Dropdown.Menu>
          </Dropdown.Popover>
        </Dropdown>
      ) : null}
      {canManage ? (
        <>
          <ConfirmDialog
            state={deleteState}
            title={t("card.deleteTitle", { name: server.name })}
            description={t("card.deleteConfirm")}
            confirmLabel={tCommon("delete")}
            cancelLabel={tCommon("cancel")}
            pending={busy}
            onConfirm={remove}
          />
          <ConfirmDialog
            state={signOutState}
            status="warning"
            title={t("oauth.signOut")}
            description={t("oauth.signOutConfirm", { name: server.name })}
            confirmLabel={t("oauth.signOut")}
            cancelLabel={tCommon("cancel")}
            pending={busy}
            onConfirm={signOut}
          />
        </>
      ) : null}
    </div>
  );
}
