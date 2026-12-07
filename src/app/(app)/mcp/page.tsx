"use client";

import { useEffect, useState } from "react";
import { Alert, Button, CloseButton, useOverlayState } from "@heroui/react";
import { Blocks, ImagePlus, LibraryBig, Plug, Sparkles } from "lucide-react";
import { useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import PageHeader from "@/components/console/page-header";
import PageStatus, { LoadError } from "@/components/console/page-status";
import PageTabs from "@/components/console/page-tabs";
import InstallDialog from "@/components/mcp/install-dialog";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { useActionData } from "@/lib/hooks/use-action-data";
import { setSearchParams, useSearchParam } from "@/lib/hooks/use-search-param";
import type { Permission } from "@/types/auth";
import type { McpServerView } from "@/types/mcp";
import {
  disconnectInstallationOAuthAction,
  loadMcpServersAction,
  loadMcpTabsAction,
  saveMcpInstallationAction,
  setMcpTemplateAction,
  startInstallationOAuthAction,
} from "./_action";
import AccessDialog from "./_components/access-dialog";
import AccessTab from "./_components/access-tab";
import AddServerMenu, { type AddChoice } from "./_components/add-server-menu";
import BuilderDialog from "./_components/builder-dialog";
import KnowledgeDialog from "./_components/knowledge-dialog";
import MediaDialog from "./_components/media-dialog";
import PermissionsDialog from "./_components/permissions-dialog";
import PersonalCredentialDialog from "./_components/personal-credential-dialog";
import ServerDialog from "./_components/server-dialog";
import ServerList from "./_components/server-list";
import BuiltInEndpoints from "./_components/built-in-endpoints";
import ConnectDrawer from "./_components/connect-drawer";
import { connectParams, type ConnectTarget } from "./_components/connect-target";
import type { ConnectToken } from "./_components/connect-token";

const SERVER_VIEWERS: readonly Permission[] = [PERMISSIONS.SETTINGS_READ, PERMISSIONS.MCP_READ, PERMISSIONS.MCP_CONNECT];
const TOKEN_USERS: readonly Permission[] = [PERMISSIONS.KEYS_READ, PERMISSIONS.KEYS_MANAGE, PERMISSIONS.MCP_CONNECT];
const TOKEN_ISSUERS: readonly Permission[] = [PERMISSIONS.KEYS_MANAGE, PERMISSIONS.MCP_CONNECT];
const LEGACY_ACCESS_TABS = new Set(["tokens", "apps"]);

function grants(granted: readonly Permission[], wanted: readonly Permission[]): boolean {
  return granted.some((permission) => wanted.includes(permission));
}

function accessTab(
  granted: readonly Permission[],
  label: string,
  options: {
    personalServers?: McpServerView[];
    onPersonal?: (server: McpServerView) => void;
    onConnect?: (target: ConnectTarget, token: ConnectToken) => void;
  } = {},
) {
  return {
    id: "access",
    label,
    panel: (
      <AccessTab
        tokens={grants(granted, TOKEN_USERS)}
        personalServers={options.personalServers}
        onPersonal={options.onPersonal}
        onConnect={options.onConnect}
      />
    ),
  };
}

export default function McpPage() {
  const t = useTranslations("Mcp");
  const granted = useActionData(loadMcpTabsAction);
  const tab = useSearchParam("tab");
  const [handoff, setHandoff] = useState<ConnectToken | null>(null);
  useEffect(() => {
    if (tab && LEGACY_ACCESS_TABS.has(tab)) setSearchParams({ tab: "access" });
  }, [tab]);
  if (!granted.data) return <PageStatus icon={Blocks} title={t("title")} subtitle={t("subtitle")} state={granted} filters={1} tabs />;
  if (grants(granted.data, SERVER_VIEWERS)) return <McpServersPage granted={granted.data} />;
  const canIssue = grants(granted.data, TOKEN_ISSUERS);
  function connectWith(target: ConnectTarget, token: ConnectToken) {
    setHandoff(token);
    setSearchParams({ ...connectParams(target), auth: "token" });
  }
  return (
    <div className="space-y-5">
      <PageHeader icon={Blocks} title={t("title")} subtitle={t("subtitle")} />
      <PageTabs label={t("title")} tabs={[accessTab(granted.data, t("tab", { tab: "access" }), { onConnect: connectWith })]} />
      <ConnectDrawer servers={[]} stores={[]} canIssue={canIssue} handoff={handoff} onClosed={() => setHandoff(null)} />
    </div>
  );
}

function McpServersPage({ granted }: { granted: readonly Permission[] }) {
  const t = useTranslations("Mcp");
  const tError = useTranslations("Error");
  const oauthResult = useSearchParam("oauth");
  const oauthReason = useSearchParam("reason") ?? "";
  const oauthServer = useSearchParam("server") ?? "";
  const tab = useSearchParam("tab");
  const page = useActionData(loadMcpServersAction);
  const canIssue = grants(granted, TOKEN_ISSUERS);
  const [handoff, setHandoff] = useState<ConnectToken | null>(null);
  const { data, setData } = page;
  const [editing, setEditing] = useState<McpServerView | null>(null);
  const [access, setAccess] = useState<McpServerView | null>(null);
  const [permissions, setPermissions] = useState<McpServerView | null>(null);
  const [install, setInstall] = useState<McpServerView | null>(null);
  const [personal, setPersonal] = useState<McpServerView | null>(null);
  const [dialogKey, setDialogKey] = useState(0);
  const formState = useOverlayState();
  const accessState = useOverlayState();
  const permissionsState = useOverlayState();
  const installState = useOverlayState();
  const personalState = useOverlayState();
  const builderState = useOverlayState();
  const mediaState = useOverlayState();
  const knowledgeState = useOverlayState();

  if (!data) return <PageStatus icon={Blocks} title={t("title")} subtitle={t("subtitle")} state={page} filters={1} tabs />;

  const { servers, canManage, canInstall, canAssign, canRead, canConnectPersonal, companyId, companies, redirectUri } = data;
  const connectedName = servers.find((row) => row.id === oauthServer)?.name ?? "";
  const personalServers = canConnectPersonal ? servers.filter((row) => row.enabled && row.credentialMode === "person") : [];
  const dismissOAuth = () => setSearchParams({ oauth: null, reason: null, server: null });

  function replace(server: McpServerView) {
    setData((current) => ({
      ...current,
      servers: current.servers.some((row) => row.id === server.id)
        ? current.servers.map((row) => (row.id === server.id ? server : row))
        : [...current.servers, server].sort((a, b) => a.name.localeCompare(b.name)),
    }));
    setAccess((current) => (current?.id === server.id ? server : current));
    setPermissions((current) => (current?.id === server.id ? server : current));
    setInstall((current) => (current?.id === server.id ? server : current));
    setPersonal((current) => (current?.id === server.id ? server : current));
  }

  function connectWith(target: ConnectTarget, token: ConnectToken) {
    setHandoff(token);
    setSearchParams({ ...connectParams(target), auth: "token" });
  }

  function openWith(state: ReturnType<typeof useOverlayState>, select: () => void) {
    select();
    setDialogKey((n) => n + 1);
    state.open();
  }

  function dialogFor(server: McpServerView) {
    if (server.kind === "media") return mediaState;
    return server.kind === "knowledge" ? knowledgeState : formState;
  }

  function add(choice: AddChoice) {
    if (choice === "build") openWith(builderState, () => {});
    else if (choice === "media") openWith(mediaState, () => setEditing(null));
    else if (choice === "knowledge") openWith(knowledgeState, () => setEditing(null));
    else openWith(formState, () => setEditing(null));
  }

  const onServers = !tab || tab === "servers";
  const handlers = {
    onEdit: (server: McpServerView) => openWith(dialogFor(server), () => setEditing(server)),
    onAccess: (server: McpServerView) => openWith(accessState, () => setAccess(server)),
    onPermissions: (server: McpServerView) => openWith(permissionsState, () => setPermissions(server)),
    onInstall: (server: McpServerView) => openWith(installState, () => setInstall(server)),
    onPersonal: (server: McpServerView) => openWith(personalState, () => setPersonal(server)),
    onChanged: replace,
    onDeleted: (id: string) =>
      setData((current) => ({ ...current, servers: current.servers.filter((row) => row.id !== id) })),
  };

  return (
    <div className="space-y-5">
      <PageHeader
        icon={Blocks}
        title={t("title")}
        subtitle={t("subtitle")}
        actions={
          servers.length && canManage && onServers ? <AddServerMenu onChoose={add} /> : undefined
        }
      />
      <PageTabs
        label={t("title")}
        tabs={[
          {
            id: "servers",
            label: t("tab", { tab: "servers" }),
            panel: (
              <div className="space-y-10">
                <div className="space-y-5">
                <LoadError state={page} />
                {oauthResult === "connected" || oauthResult === "failed" ? (
                  <Alert status={oauthResult === "connected" ? "success" : "danger"}>
                    <Alert.Indicator />
                    <Alert.Content>
                      <Alert.Title>
                        {t("oauth.result", { result: oauthResult, named: String(Boolean(connectedName)), name: connectedName })}
                      </Alert.Title>
                      {oauthResult === "failed" ? <Alert.Description>{tError("code", { code: oauthReason })}</Alert.Description> : null}
                    </Alert.Content>
                    <CloseButton aria-label={t("oauth.dismiss")} onPress={dismissOAuth} />
                  </Alert>
                ) : null}
                {canManage ? null : (
                  <Alert status="accent">
                    <Alert.Indicator />
                    <Alert.Content>
                      <Alert.Description>
                        {canInstall ? t("installOnly") : canRead ? t("readOnly") : t("connectOnly")}
                      </Alert.Description>
                    </Alert.Content>
                  </Alert>
                )}
                {servers.length === 0 ? (
                  <EmptyState
                    icon={Blocks}
                    title={t("empty.title")}
                    description={t("empty.description")}
                    action={
                      canManage ? (
                        <>
                          <Button variant="secondary" onPress={() => add("build")}>
                            <Sparkles size={16} aria-hidden />
                            {t("addChoice", { choice: "build" })}
                          </Button>
                          <Button variant="secondary" onPress={() => add("media")}>
                            <ImagePlus size={16} aria-hidden />
                            {t("addChoice", { choice: "media" })}
                          </Button>
                          <Button variant="secondary" onPress={() => add("knowledge")}>
                            <LibraryBig size={16} aria-hidden />
                            {t("addChoice", { choice: "knowledge" })}
                          </Button>
                          <Button onPress={() => add("connect")}>
                            <Plug size={16} aria-hidden />
                            {t("addChoice", { choice: "connect" })}
                          </Button>
                        </>
                      ) : undefined
                    }
                  />
                ) : (
                  <ServerList
                    servers={servers}
                    flags={{ canManage, canInstall, canAssign, canRead, canConnectPersonal, companyId }}
                    handlers={handlers}
                  />
                )}
                </div>
                <BuiltInEndpoints />
              </div>
            ),
          },
          accessTab(granted, t("tab", { tab: "access" }), {
            personalServers,
            onPersonal: handlers.onPersonal,
            onConnect: connectWith,
          }),
        ]}
      />
      <ConnectDrawer
        servers={servers.map((server) => ({ id: server.id, name: server.name, description: server.description }))}
        stores={data.knowledgeStores.map((store) => ({ id: store.id, name: store.name }))}
        canIssue={canIssue}
        handoff={handoff}
        onClosed={() => setHandoff(null)}
      />
      {canManage ? (
        <>
          <ServerDialog
            key={`form-${dialogKey}`}
            state={formState}
            editing={editing?.kind === "media" || editing?.kind === "knowledge" ? null : editing}
            redirectUri={redirectUri}
            onSaved={replace}
          />
          <MediaDialog
            key={`media-${dialogKey}`}
            state={mediaState}
            editing={editing?.kind === "media" ? editing : null}
            models={data.mediaModels}
            onSaved={replace}
          />
          <KnowledgeDialog
            key={`knowledge-${dialogKey}`}
            state={knowledgeState}
            editing={editing?.kind === "knowledge" ? editing : null}
            stores={data.knowledgeStores}
            onSaved={replace}
          />
          <PermissionsDialog key={`permissions-${dialogKey}`} state={permissionsState} server={permissions} onSaved={replace} />
          <BuilderDialog
            key={`builder-${dialogKey}`}
            state={builderState}
            model={data.builderModel}
            models={data.models}
            canTestModels={data.canTestModels}
            onModel={(builderModel) => setData((current) => ({ ...current, builderModel }))}
            onCreated={replace}
          />
        </>
      ) : null}
      {canAssign ? (
        <AccessDialog
          key={`access-${dialogKey}`}
          state={accessState}
          server={access}
          platform={!companyId}
          onSaved={replace}
        />
      ) : null}
      {canInstall ? (
        <InstallDialog
          key={`install-${dialogKey}`}
          state={installState}
          server={install}
          companies={companies}
          companyId={companyId}
          canManage={canManage}
          onInstall={saveMcpInstallationAction}
          onTemplate={setMcpTemplateAction}
          onSaved={replace}
          onSignIn={startInstallationOAuthAction}
          onSignOut={disconnectInstallationOAuthAction}
        />
      ) : null}
      {canConnectPersonal ? (
        <PersonalCredentialDialog
          key={`personal-${dialogKey}`}
          state={personalState}
          server={personal}
          onSaved={replace}
        />
      ) : null}
    </div>
  );
}
