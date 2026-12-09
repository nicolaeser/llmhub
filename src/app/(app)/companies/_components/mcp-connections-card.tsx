"use client";

import { useEffect, useState } from "react";
import { Button, buttonVariants, Card, Chip, useOverlayState } from "@heroui/react";
import { Blocks, ChevronDown, ChevronUp, Link2, Plus, Users } from "lucide-react";
import { useTranslations } from "next-intl";
import IconTile from "@/components/console/icon-tile";
import { LoadError, SectionLoading } from "@/components/console/page-status";
import { useErrorToast } from "@/components/console/use-error-toast";
import InstanceDialog from "@/components/mcp/instance-dialog";
import InstanceList from "@/components/mcp/instance-list";
import {
  companyConnectionOf,
  scopeKeyOf,
  sortedInstances,
  withCompanyInstances,
  withInstance,
  withoutInstance,
  type CompanyConnection,
} from "@/components/mcp/instance-view";
import { Link } from "@/i18n/routing";
import { useActionData } from "@/lib/hooks/use-action-data";
import { isActionFail } from "@/lib/http/action-result";
import type { ActionFail } from "@/types/actions";
import type { McpCompanyServers, McpInstanceView, McpServerView } from "@/types/mcp";
import { listMcpInstancesAction } from "@/app/(app)/mcp/_action";

function stateColor(state: CompanyConnection): "success" | "warning" | "default" {
  if (state === "connected") return "success";
  if (state === "missing") return "warning";
  return "default";
}

type Company = { id: string; alias: string };

function CompanyInstances({
  server,
  company,
  canInstall,
  addOnOpen,
  onServer,
}: {
  server: McpServerView;
  company: Company;
  canInstall: boolean;
  addOnOpen: boolean;
  onServer: (server: McpServerView) => void;
}) {
  const t = useTranslations("Companies.integrations");
  const tMcp = useTranslations("Mcp");
  const list = useActionData(() => listMcpInstancesAction({ serverId: server.id, orgId: company.id }));
  const [editing, setEditing] = useState<McpInstanceView | null>(null);
  const [dialogKey, setDialogKey] = useState(0);
  const dialog = useOverlayState({ defaultOpen: addOnOpen && canInstall });
  const { data, setData } = list;
  const own = data ? sortedInstances(data.instances.filter((row) => row.orgId === company.id)) : [];
  const platform = data ? data.instances.filter((row) => !row.orgId && row.enabled).length : 0;

  function open(instance: McpInstanceView | null) {
    setEditing(instance);
    setDialogKey((n) => n + 1);
    dialog.open();
  }

  function apply(next: McpInstanceView[]) {
    setData((current) => ({ ...current, instances: next }));
    onServer(withCompanyInstances(server, company.id, next));
  }

  if (!data) return list.error ? <LoadError state={list} /> : <SectionLoading rows={2} />;

  return (
    <div className="space-y-3">
      {own.length ? (
        <InstanceList
          server={server}
          instances={own}
          showScope={false}
          label={t("instancesLabel", { name: server.name })}
          onChanged={(instance) => apply(withInstance(data.instances, instance))}
          onDeleted={(id) => apply(withoutInstance(data.instances, id))}
          onEdit={open}
        />
      ) : (
        <p className="text-sm text-muted">{t("instancesEmpty", { company: company.alias })}</p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted">{t("platformInstances", { count: platform })}</p>
        {canInstall ? (
          <Button size="sm" variant="secondary" onPress={() => open(null)}>
            <Plus size={14} aria-hidden />
            {tMcp("instances.add")}
          </Button>
        ) : null}
      </div>
      {canInstall ? (
        <InstanceDialog
          key={`instance-${dialogKey}`}
          state={dialog}
          server={server}
          editing={editing}
          scopes={[{ key: scopeKeyOf(company.id), orgId: company.id, label: company.alias }]}
          takenSlugs={data.instances.filter((row) => row.id !== editing?.id).map((row) => row.slug)}
          onSaved={(instance) => apply(withInstance(data.instances, instance))}
        />
      ) : null}
    </div>
  );
}

export default function McpConnectionsCard({
  orgId,
  load,
}: {
  orgId: string;
  load: (orgId: string) => Promise<McpCompanyServers | ActionFail>;
}) {
  const t = useTranslations("Companies.integrations");
  const showError = useErrorToast();
  const [data, setData] = useState<McpCompanyServers | null>(null);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [adding, setAdding] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    load(orgId).then((result) => {
      if (!active) return;
      if (isActionFail(result)) {
        if (result.error !== "FORBIDDEN" && result.error !== "Forbidden") showError(result.error);
        setFailed(true);
        return;
      }
      setData(result);
    });
    return () => {
      active = false;
    };
  }, [orgId, load, showError]);

  if (failed) return null;

  function replace(server: McpServerView) {
    setData((current) =>
      current ? { ...current, servers: current.servers.map((row) => (row.id === server.id ? server : row)) } : current,
    );
  }

  function toggle(id: string, open: boolean) {
    if (!open && adding === id) setAdding(null);
    setExpanded((current) => {
      const next = new Set(current);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function connect(id: string) {
    setAdding(id);
    toggle(id, true);
  }

  const connected = data ? data.servers.filter((server) => companyConnectionOf(server.installations, orgId) === "connected").length : 0;

  return (
    <Card>
      <Card.Header className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <IconTile icon={Blocks} size="sm" />
          <div className="min-w-0 space-y-1">
            <Card.Title>{t("title")}</Card.Title>
            <Card.Description>{t("description")}</Card.Description>
          </div>
        </div>
        {data && data.servers.length ? (
          <Chip size="sm" variant="soft" color={connected === data.servers.length ? "success" : "warning"}>
            {t("summary", { count: connected, total: data.servers.length })}
          </Chip>
        ) : null}
      </Card.Header>
      <Card.Content>
        {!data ? (
          <SectionLoading rows={2} />
        ) : data.servers.length === 0 ? (
          <p className="text-sm text-muted">{t("empty")}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {data.servers.map((server) => {
              const state = companyConnectionOf(server.installations, orgId);
              const own = server.installations.filter((item) => item.orgId === orgId);
              const isOpen = expanded.has(server.id);
              const panelId = `mcp-instances-${server.id}`;
              return (
                <li key={server.id} className="space-y-3 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium break-all text-foreground">{server.name}</span>
                        {server.kind === "hosted" ? (
                          <Chip size="sm" variant="soft">
                            {t("hosted")}
                          </Chip>
                        ) : null}
                        <Chip size="sm" variant="soft" color={stateColor(state)}>
                          {t("state", { state })}
                        </Chip>
                        {own.length ? (
                          <Chip size="sm" variant="soft">
                            {t("instances", { count: own.length })}
                          </Chip>
                        ) : null}
                      </div>
                      <p className="text-xs text-muted">{t("tools", { count: server.tools.length })}</p>
                      {server.description ? <p className="text-sm text-muted">{server.description}</p> : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        href={`/mcp/${server.id}?tab=access`}
                        aria-label={t("accessLabel", { name: server.name })}
                        className={buttonVariants({ size: "sm", variant: "tertiary" })}
                      >
                        <Users size={14} aria-hidden />
                        {t("access")}
                      </Link>
                      {data.canInstall && own.length === 0 && !isOpen ? (
                        <Button size="sm" variant="secondary" onPress={() => connect(server.id)}>
                          <Link2 size={14} aria-hidden />
                          {t("action", { state: "missing" })}
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-expanded={isOpen}
                        aria-controls={panelId}
                        aria-label={t("instancesToggle", { name: server.name, open: String(isOpen) })}
                        onPress={() => toggle(server.id, !isOpen)}
                      >
                        {t("instancesShow", { open: String(isOpen) })}
                        {isOpen ? <ChevronUp size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}
                      </Button>
                    </div>
                  </div>
                  {isOpen ? (
                    <section id={panelId} aria-label={t("instancesLabel", { name: server.name })}>
                      <CompanyInstances
                        server={server}
                        company={data.company}
                        canInstall={data.canInstall}
                        addOnOpen={adding === server.id}
                        onServer={replace}
                      />
                    </section>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </Card.Content>
    </Card>
  );
}
