"use client";

import { useEffect, useState } from "react";
import { Alert, Button, CloseButton, useOverlayState } from "@heroui/react";
import { Blocks, ImagePlus, LibraryBig, Plug, Sparkles } from "lucide-react";
import { useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import PageHeader from "@/components/console/page-header";
import PageStatus, { LoadError } from "@/components/console/page-status";
import PageTabs from "@/components/console/page-tabs";
import { useRouter } from "@/i18n/routing";
import { useActionData } from "@/lib/hooks/use-action-data";
import { setSearchParams, useSearchParam } from "@/lib/hooks/use-search-param";
import type { McpCapabilities, McpServerView } from "@/types/mcp";
import { loadMcpServersAction, loadMcpTabsAction } from "./_action";
import AccessTab from "./_components/access-tab";
import AddServerMenu, { type AddChoice } from "./_components/add-server-menu";
import BuilderDialog from "./_components/builder-dialog";
import KnowledgeDialog from "./_components/knowledge-dialog";
import MediaDialog from "./_components/media-dialog";
import ServerDialog from "./_components/server-dialog";
import ServerList from "./_components/server-list";
import BuiltInEndpoints from "./_components/built-in-endpoints";
import CapabilitiesCard from "./_components/capabilities-card";
import ConnectDrawer from "./_components/connect-drawer";
import { connectParams, type ConnectTarget } from "./_components/connect-target";
import type { ConnectToken } from "./_components/connect-token";
import { serverHref } from "./_components/next-step";

const LEGACY_ACCESS_TABS = new Set(["tokens", "apps"]);

function seesServers(capabilities: McpCapabilities): boolean {
  return capabilities.view || capabilities.useSelf;
}

function issuesTokens(capabilities: McpCapabilities): boolean {
  return capabilities.useSelf || capabilities.issueForOthers;
}

function accessTab(
  capabilities: McpCapabilities,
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
        tokens={issuesTokens(capabilities)}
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
  if (seesServers(granted.data)) return <McpServersPage capabilities={granted.data} />;
  const canIssue = issuesTokens(granted.data);
  function connectWith(target: ConnectTarget, token: ConnectToken) {
    setHandoff(token);
    setSearchParams({ ...connectParams(target), auth: "token" });
  }
  return (
    <div className="space-y-5">
      <PageHeader icon={Blocks} title={t("title")} subtitle={t("subtitle")} />
      <CapabilitiesCard capabilities={granted.data} />
      <PageTabs label={t("title")} tabs={[accessTab(granted.data, t("tab", { tab: "access" }), { onConnect: connectWith })]} />
      <ConnectDrawer servers={[]} stores={[]} canIssue={canIssue} handoff={handoff} onClosed={() => setHandoff(null)} />
    </div>
  );
}

function McpServersPage({ capabilities }: { capabilities: McpCapabilities }) {
  const t = useTranslations("Mcp");
  const tError = useTranslations("Error");
  const router = useRouter();
  const oauthResult = useSearchParam("oauth");
  const oauthReason = useSearchParam("reason") ?? "";
  const oauthServer = useSearchParam("server") ?? "";
  const tab = useSearchParam("tab");
  const page = useActionData(loadMcpServersAction);
  const canIssue = issuesTokens(capabilities);
  const [handoff, setHandoff] = useState<ConnectToken | null>(null);
  const { data, setData } = page;
  const [dialogKey, setDialogKey] = useState(0);
  const formState = useOverlayState();
  const builderState = useOverlayState();
  const mediaState = useOverlayState();
  const knowledgeState = useOverlayState();
  const extendState = useOverlayState();
  const [extending, setExtending] = useState<McpServerView | null>(null);
  const signedIn = oauthResult === "connected" && Boolean(oauthServer);

  useEffect(() => {
    if (signedIn) router.replace(`${serverHref(oauthServer, "connection")}&oauth=connected&server=${encodeURIComponent(oauthServer)}`);
  }, [signedIn, oauthServer, router]);

  if (!data || signedIn) return <PageStatus icon={Blocks} title={t("title")} subtitle={t("subtitle")} state={page} filters={1} tabs />;

  const { servers, canManage, canInstall, canRead, canConnectPersonal, companyId, redirectUri } = data;
  const personalServers = canConnectPersonal ? servers.filter((row) => row.enabled && row.credentialMode === "person") : [];
  const dismissOAuth = () => setSearchParams({ oauth: null, reason: null, server: null });

  function replace(server: McpServerView) {
    setData((current) => ({
      ...current,
      servers: current.servers.some((row) => row.id === server.id)
        ? current.servers.map((row) => (row.id === server.id ? server : row))
        : [...current.servers, server].sort((a, b) => a.name.localeCompare(b.name)),
    }));
  }

  function created(server: McpServerView) {
    replace(server);
    router.push(serverHref(server.id));
  }

  function connectWith(target: ConnectTarget, token: ConnectToken) {
    setHandoff(token);
    setSearchParams({ ...connectParams(target), auth: "token" });
  }

  function extend(server: McpServerView) {
    setExtending(server);
    setDialogKey((n) => n + 1);
    extendState.open();
  }

  function add(choice: AddChoice) {
    setDialogKey((n) => n + 1);
    if (choice === "build") builderState.open();
    else if (choice === "media") mediaState.open();
    else if (choice === "knowledge") knowledgeState.open();
    else formState.open();
  }

  const onServers = !tab || tab === "servers";

  return (
    <div className="space-y-5">
      <PageHeader
        icon={Blocks}
        title={t("title")}
        subtitle={t("subtitle")}
        actions={servers.length && canManage && onServers ? <AddServerMenu onChoose={add} /> : undefined}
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
                  {oauthResult === "failed" ? (
                    <Alert status="danger">
                      <Alert.Indicator />
                      <Alert.Content>
                        <Alert.Title>{t("oauth.result", { result: "failed", named: "false", name: "" })}</Alert.Title>
                        <Alert.Description>{tError("code", { code: oauthReason })}</Alert.Description>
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
                  <CapabilitiesCard capabilities={capabilities} />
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
                      role={{ manage: canManage, installs: canInstall, companyId }}
                      onChanged={replace}
                      onDeleted={(id) => setData((current) => ({ ...current, servers: current.servers.filter((row) => row.id !== id) }))}
                      onExtend={canManage ? extend : undefined}
                    />
                  )}
                </div>
                <BuiltInEndpoints />
              </div>
            ),
          },
          accessTab(capabilities, t("tab", { tab: "access" }), {
            personalServers,
            onPersonal: (server) => router.push(serverHref(server.id, "connection")),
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
          <ServerDialog key={`form-${dialogKey}`} state={formState} redirectUri={redirectUri} onSaved={created} />
          <MediaDialog key={`media-${dialogKey}`} state={mediaState} editing={null} models={data.mediaModels} onSaved={created} />
          <KnowledgeDialog
            key={`knowledge-${dialogKey}`}
            state={knowledgeState}
            editing={null}
            stores={data.knowledgeStores}
            onSaved={created}
          />
          <BuilderDialog
            key={`builder-${dialogKey}`}
            state={builderState}
            model={data.builderModel}
            jevModel={data.builderJevModel}
            models={data.models}
            canTestModels={data.canTestModels}
            onModel={(builderModel) => setData((current) => ({ ...current, builderModel }))}
            onJevModel={(builderJevModel) => setData((current) => ({ ...current, builderJevModel }))}
            onCreated={created}
          />
          {extending ? (
            <BuilderDialog
              key={`extend-${dialogKey}`}
              state={extendState}
              model={data.builderModel}
              jevModel={data.builderJevModel}
              models={data.models}
              canTestModels={data.canTestModels}
              extend={{ id: extending.id, name: extending.name, url: extending.url }}
              onModel={(builderModel) => setData((current) => ({ ...current, builderModel }))}
              onJevModel={(builderJevModel) => setData((current) => ({ ...current, builderJevModel }))}
              onCreated={replace}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}
