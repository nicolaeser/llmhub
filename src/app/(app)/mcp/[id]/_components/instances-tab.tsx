"use client";

import { useState } from "react";
import { Button, Card, Chip, useOverlayState } from "@heroui/react";
import { Plus, Server, Split } from "lucide-react";
import { useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import IconTile from "@/components/console/icon-tile";
import { LoadError, SectionLoading } from "@/components/console/page-status";
import InstanceDialog from "@/components/mcp/instance-dialog";
import InstanceList from "@/components/mcp/instance-list";
import {
  countOf,
  editableScopes,
  serverHasDefault,
  sortedInstances,
  withInstance,
  withoutInstance,
} from "@/components/mcp/instance-view";
import { useActionData } from "@/lib/hooks/use-action-data";
import { useSearchParam } from "@/lib/hooks/use-search-param";
import { MCP_DEFAULT_INSTANCE_SLUG } from "@/lib/mcp/instance-slug";
import type { McpInstanceView, McpServerView } from "@/types/mcp";
import { listMcpInstancesAction } from "../../_action";
import InstancePersonalDialog from "./instance-personal-dialog";

export default function InstancesTab({
  server,
  companies,
  canConnectPersonal,
  onServerChanged,
}: {
  server: McpServerView;
  companies: { id: string; alias: string }[];
  canConnectPersonal: boolean;
  onServerChanged: (server: McpServerView) => void;
}) {
  const t = useTranslations("Mcp");
  const list = useActionData(() => listMcpInstancesAction({ serverId: server.id }));
  const focusId = useSearchParam("instance") ?? null;
  const [editing, setEditing] = useState<McpInstanceView | null>(null);
  const [personalFor, setPersonalFor] = useState<McpInstanceView | null>(null);
  const [dialogKey, setDialogKey] = useState(0);
  const dialogState = useOverlayState();
  const personalState = useOverlayState();
  const { data, setData } = list;

  if (!data) return list.error ? <LoadError state={list} /> : <SectionLoading shape="table" rows={3} />;

  const scopes = editableScopes(server, data, companies, t("instances.scope.platform"));
  const instances = sortedInstances(data.instances);
  const count = countOf(instances);
  const personal = server.credentialMode === "person" && canConnectPersonal;
  const hasDefault = serverHasDefault(server);

  function open(instance: McpInstanceView | null) {
    setEditing(instance);
    setDialogKey((n) => n + 1);
    dialogState.open();
  }

  function openPersonal(instance: McpInstanceView) {
    setPersonalFor(instance);
    setDialogKey((n) => n + 1);
    personalState.open();
  }

  function saved(instance: McpInstanceView) {
    setData((current) => ({ ...current, instances: withInstance(current.instances, instance) }));
  }

  const addButton = scopes.length ? (
    <Button onPress={() => open(null)}>
      <Plus size={16} aria-hidden />
      {t("instances.add")}
    </Button>
  ) : null;

  return (
    <div className="space-y-5">
      {instances.length === 0 ? (
        <EmptyState
          icon={Split}
          title={t("instances.empty.title")}
          description={t("instances.empty.description", { kind: server.kind === "hosted" ? "hosted" : "remote" })}
          action={addButton ?? <p className="text-sm text-muted">{t("instances.empty.readOnly")}</p>}
        />
      ) : (
        <Card>
          <Card.Header className="flex-row flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 items-start gap-3">
              <IconTile icon={Server} size="sm" />
              <div className="min-w-0 space-y-1">
                <Card.Title>{t("instances.title")}</Card.Title>
                <Card.Description>{t("instances.description")}</Card.Description>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Chip size="sm" variant="soft">
                {t("instances.count", { count: count.total })}
              </Chip>
              {count.failing ? (
                <Chip size="sm" variant="soft" color="danger">
                  {t("instances.failing", { count: count.failing })}
                </Chip>
              ) : null}
              {addButton}
            </div>
          </Card.Header>
          <Card.Content>
            <InstanceList
              server={server}
              instances={instances}
              personal={personal}
              label={t("instances.title")}
              focusId={focusId}
              onChanged={saved}
              onDeleted={(id) => setData((current) => ({ ...current, instances: withoutInstance(current.instances, id) }))}
              onEdit={open}
              onPersonal={personal ? openPersonal : undefined}
              onServerChanged={data.canManagePlatform ? onServerChanged : undefined}
            />
          </Card.Content>
        </Card>
      )}
      <Card variant="secondary">
        <Card.Header>
          <Card.Title>{t("instances.choose.title")}</Card.Title>
          <Card.Description>{t("instances.choose.description")}</Card.Description>
        </Card.Header>
        {hasDefault ? (
          <Card.Content>
            <p className="text-xs break-words text-muted">
              {t("instances.choose.default", { slug: MCP_DEFAULT_INSTANCE_SLUG, url: server.url })}
            </p>
          </Card.Content>
        ) : null}
      </Card>
      {scopes.length || editing ? (
        <InstanceDialog
          key={`instance-${dialogKey}`}
          state={dialogState}
          server={server}
          editing={editing}
          scopes={scopes}
          takenSlugs={instances.filter((row) => row.id !== editing?.id).map((row) => row.slug)}
          onSaved={saved}
        />
      ) : null}
      {personalFor ? (
        <InstancePersonalDialog
          key={`personal-${dialogKey}`}
          state={personalState}
          server={server}
          instance={personalFor}
          onChanged={list.reload}
        />
      ) : null}
    </div>
  );
}
