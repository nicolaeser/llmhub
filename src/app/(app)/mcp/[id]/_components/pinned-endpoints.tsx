"use client";

import { Button, Card } from "@heroui/react";
import { ArrowRight } from "lucide-react";
import { useTranslations } from "next-intl";
import CopyButton from "@/components/console/copy-button";
import { LoadError, SectionLoading } from "@/components/console/page-status";
import { sortedInstances } from "@/components/mcp/instance-view";
import { useActionData } from "@/lib/hooks/use-action-data";
import { useOrigin } from "@/lib/hooks/use-origin";
import { mcpInstanceEndpointPath } from "@/lib/mcp/endpoint-paths";
import type { McpServerView } from "@/types/mcp";
import { listMcpInstancesAction } from "../../_action";

export default function PinnedEndpoints({ server, onOpenInstances }: { server: McpServerView; onOpenInstances: () => void }) {
  const t = useTranslations("Mcp");
  const origin = useOrigin();
  const list = useActionData(() => listMcpInstancesAction({ serverId: server.id }));
  const rows = list.data ? sortedInstances(list.data.instances.filter((row) => row.enabled)) : [];

  return (
    <Card>
      <Card.Header className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Card.Title>{t("instances.pinned.title")}</Card.Title>
          <Card.Description>{t("instances.choose.description")}</Card.Description>
        </div>
        <Button size="sm" variant="secondary" onPress={onOpenInstances}>
          {t("server.details.show", { tab: "instances" })}
          <ArrowRight size={14} aria-hidden />
        </Button>
      </Card.Header>
      <Card.Content>
        {!list.data ? (
          list.error ? (
            <LoadError state={list} />
          ) : (
            <SectionLoading rows={2} />
          )
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted">{t("instances.pinned.empty")}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {rows.map((row) => {
              const url = `${origin}${mcpInstanceEndpointPath(server.id, row.slug)}`;
              return (
                <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="text-sm font-medium break-words text-foreground">
                      {row.name}
                      <span className="ml-2 font-mono text-xs text-muted">{row.slug}</span>
                    </p>
                    <code className="block font-mono text-xs break-all text-muted">{url}</code>
                  </div>
                  <CopyButton text={url} label={t("instances.copyPinned", { name: row.name })} />
                </li>
              );
            })}
          </ul>
        )}
      </Card.Content>
    </Card>
  );
}
