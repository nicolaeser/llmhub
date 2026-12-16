"use client";

import { use, useState } from "react";
import { Alert, Chip, CloseButton, useOverlayState } from "@heroui/react";
import { Blocks, SearchX } from "lucide-react";
import { useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import PageHeader from "@/components/console/page-header";
import PageStatus from "@/components/console/page-status";
import PageTabs from "@/components/console/page-tabs";
import { useRouter } from "@/i18n/routing";
import { useActionData } from "@/lib/hooks/use-action-data";
import { instancesSupported } from "@/components/mcp/instance-view";
import { setSearchParams, useSearchParam } from "@/lib/hooks/use-search-param";
import type { McpServerView } from "@/types/mcp";
import type { McpVerifySummary } from "@/types/mcp-verify";
import { loadMcpServersAction, mcpReadinessAction } from "../_action";
import BuilderDialog from "../_components/builder-dialog";
import ConnectDrawer from "../_components/connect-drawer";
import KnowledgeDialog from "../_components/knowledge-dialog";
import MediaDialog from "../_components/media-dialog";
import NextStepButton from "../_components/next-step";
import ServerAccessPanel from "../_components/server-access-panel";
import ServerMenu from "../_components/server-actions";
import { KindChip } from "../_components/server-row";
import { localKind, nextStepOf } from "../_components/server-view";
import BasicsDialog from "./_components/basics-dialog";
import ConnectionTab from "./_components/connection-tab";
import InstancesTab from "./_components/instances-tab";
import OverviewTab from "./_components/overview-tab";
import ToolsTab from "./_components/tools-tab";
import ServerSkeleton from "./_components/server-skeleton";

export default function McpServerRoute({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const t = useTranslations("Mcp");
  const router = useRouter();
  const page = useActionData(loadMcpServersAction);
  const readiness = useActionData(() => mcpReadinessAction({ serverIds: [id] }));
  const oauthResult = useSearchParam("oauth");
  const [dialogKey, setDialogKey] = useState(0);
  const [verified, setVerified] = useState<McpVerifySummary | null>(null);
  const editState = useOverlayState();
  const extendState = useOverlayState();
  const { data, setData } = page;
  const back = { href: "/mcp", label: t("server.back") };

  if (!data) {
    if (page.error === null) return <ServerSkeleton />;
    return <PageStatus icon={Blocks} back={back} title={t("title")} state={page} />;
  }

  const server = data.servers.find((row) => row.id === id);
  if (!server) {
    return (
      <div>
        <PageHeader icon={Blocks} back={back} title={t("title")} />
        <EmptyState icon={SearchX} title={t("server.notFoundTitle")} description={t("server.notFound")} />
      </div>
    );
  }

  const manages = data.canManage;
  const role = { manage: manages, installs: data.canInstall, companyId: data.companyId };
  const mine = readiness.data?.find((item) => item.serverId === id) ?? null;
  const step = nextStepOf(server, mine, role);

  function replace(next: McpServerView) {
    setData((current) => ({ ...current, servers: current.servers.map((row) => (row.id === next.id ? next : row)) }));
    readiness.reload();
  }

  function openTab(tab: string) {
    setSearchParams({ tab });
  }

  function edit() {
    setDialogKey((n) => n + 1);
    editState.open();
  }

  function extend() {
    setDialogKey((n) => n + 1);
    extendState.open();
  }

  const tabs = [
    {
      id: "overview",
      label: t("server.tab", { tab: "overview" }),
      panel: (
        <OverviewTab
          server={server}
          readiness={mine}
          readinessFailed={readiness.error !== null}
          role={role}
          canRead={data.canRead}
          onChanged={replace}
          onEdit={manages ? edit : null}
          onOpenTab={openTab}
        />
      ),
    },
    {
      id: "connection",
      label: t("server.tab", { tab: "connection" }),
      panel: (
        <ConnectionTab
          server={server}
          access={{
            manages,
            canAssign: data.canAssign,
            canRead: data.canRead,
            canConnectPersonal: data.canConnectPersonal,
            companies: data.companies,
            redirectUri: data.redirectUri,
            capabilities: data.capabilities,
          }}
          onChanged={replace}
          onOpenInstances={() => openTab("instances")}
        />
      ),
    },
    {
      id: "tools",
      label: t("server.tab", { tab: "tools" }),
      panel: (
        <ToolsTab
          key={`${server.id}:${server.updatedAt}`}
          server={server}
          manages={manages}
          verified={verified}
          onChanged={replace}
          onVerified={setVerified}
          onExtend={manages ? extend : undefined}
        />
      ),
    },
    ...(instancesSupported(server)
      ? [
          {
            id: "instances",
            label: t("server.tab", { tab: "instances" }),
            panel: (
              <InstancesTab
                server={server}
                companies={data.companies}
                canConnectPersonal={data.canConnectPersonal}
                onServerChanged={replace}
              />
            ),
          },
        ]
      : []),
    ...(data.canRead
      ? [
          {
            id: "access",
            label: t("server.tab", { tab: "access" }),
            panel: <ServerAccessPanel server={server} capabilities={data.capabilities} onChanged={replace} />,
          },
        ]
      : []),
  ];

  return (
    <div>
      <PageHeader
        icon={Blocks}
        back={back}
        title={server.name}
        subtitle={server.description || t("server.subtitle", { kind: server.kind })}
        actions={
          <>
            {step.kind !== "none" ? (
              <NextStepButton server={server} step={step} onChanged={replace} onOpenConnection={() => openTab("connection")} />
            ) : null}
            <ServerMenu
              server={server}
              manages={manages}
              detail
              label={t("server.more")}
              onChanged={replace}
              onDeleted={() => router.push("/mcp")}
              onEdit={edit}
              onExtend={manages ? extend : undefined}
            />
          </>
        }
      />
      <div className="-mt-4 mb-6 flex flex-wrap items-center gap-2">
        <KindChip server={server} />
        {localKind(server) ? null : (
          <Chip size="sm" variant="soft">
            {t("form.credentialModeOption", { mode: server.credentialMode })}
          </Chip>
        )}
        {server.internal ? (
          <Chip size="sm" variant="soft">
            {t("internal")}
          </Chip>
        ) : null}
        {server.enabled ? null : (
          <Chip size="sm" variant="soft">
            {t("server.health", { health: "disabled" })}
          </Chip>
        )}
      </div>
      {oauthResult === "connected" ? (
        <Alert status="success" className="mb-5">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t("oauth.result", { result: "connected", named: "true", name: server.name })}</Alert.Title>
          </Alert.Content>
          <CloseButton aria-label={t("oauth.dismiss")} onPress={() => setSearchParams({ oauth: null, server: null, instance: null })} />
        </Alert>
      ) : null}
      <PageTabs label={t("server.tabsLabel")} tabs={tabs} />
      <ConnectDrawer
        servers={data.servers.map((row) => ({ id: row.id, name: row.name, description: row.description }))}
        stores={data.knowledgeStores.map((store) => ({ id: store.id, name: store.name }))}
        canIssue={data.capabilities.useSelf || data.capabilities.issueForOthers}
      />
      {manages && server.kind === "media" ? (
        <MediaDialog key={`edit-${dialogKey}`} state={editState} editing={server} models={data.mediaModels} onSaved={replace} />
      ) : null}
      {manages && server.kind === "knowledge" ? (
        <KnowledgeDialog key={`edit-${dialogKey}`} state={editState} editing={server} stores={data.knowledgeStores} onSaved={replace} />
      ) : null}
      {manages && !localKind(server) ? (
        <BasicsDialog key={`edit-${dialogKey}`} state={editState} server={server} onSaved={replace} />
      ) : null}
      {manages && server.kind === "hosted" ? (
        <BuilderDialog
          key={`extend-${dialogKey}`}
          state={extendState}
          model={data.builderModel}
          jevModel={data.builderJevModel}
          models={data.models}
          canTestModels={data.canTestModels}
          extend={{ id: server.id, name: server.name, url: server.url }}
          onModel={(builderModel) => setData((current) => ({ ...current, builderModel }))}
          onJevModel={(builderJevModel) => setData((current) => ({ ...current, builderJevModel }))}
          onCreated={replace}
        />
      ) : null}
    </div>
  );
}
