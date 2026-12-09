"use client";

import { useTransition } from "react";
import { Button, Card, Skeleton, Spinner, toast } from "@heroui/react";
import { ArrowRight, Pencil, PlugZap, RefreshCw } from "lucide-react";
import { useTranslations } from "next-intl";
import { useErrorToast } from "@/components/console/use-error-toast";
import { setSearchParams } from "@/lib/hooks/use-search-param";
import { isActionFail } from "@/lib/http/action-result";
import type { McpReadiness, McpServerView } from "@/types/mcp";
import { refreshMcpServerAction } from "../../_action";
import { connectParams } from "../../_components/connect-target";
import NextStepButton from "../../_components/next-step";
import { chooseInstancePerCall, instancesSupported, serverHasDefault } from "@/components/mcp/instance-view";
import { HealthLine, InstanceChips, ReadinessLine, ServerEndpoint, ServerTools, StatusChip } from "../../_components/server-row";
import {
  accessOf,
  HEALTH_TONE,
  healthOf,
  localKind,
  nextStepOf,
  READINESS_TONE,
  type StepRole,
} from "../../_components/server-view";

export default function OverviewTab({
  server,
  readiness,
  readinessFailed,
  role,
  canRead,
  onChanged,
  onEdit,
  onOpenTab,
}: {
  server: McpServerView;
  readiness: McpReadiness | null;
  readinessFailed: boolean;
  role: StepRole;
  canRead: boolean;
  onChanged: (server: McpServerView) => void;
  onEdit: (() => void) | null;
  onOpenTab: (tab: "connection" | "tools" | "access" | "instances") => void;
}) {
  const t = useTranslations("Mcp");
  const showError = useErrorToast();
  const [checking, startCheck] = useTransition();
  const health = healthOf(server);
  const accessStep = nextStepOf(server, readiness, { ...role, manage: false });
  const ownStep = role.manage && accessStep.kind === "ask" ? { kind: "none" as const } : accessStep;
  const shownStep = ownStep.kind === "connect_client" ? { kind: "none" as const } : ownStep;
  const access = accessOf(server);
  const perCall = chooseInstancePerCall(server.instanceCount, serverHasDefault(server));

  function recheck() {
    startCheck(async () => {
      const result = await refreshMcpServerAction(server.id);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onChanged(result.server);
      if (result.server.lastError) toast.danger(t("errors.code", { code: result.server.lastError }));
      else toast(t("card.reloaded", { count: result.server.tools.length }), { variant: "success" });
    });
  }

  return (
    <div className="space-y-5">
      <Card>
        <Card.Header>
          <Card.Title>{t("server.statusTitle")}</Card.Title>
        </Card.Header>
        <Card.Content className="grid gap-6 md:grid-cols-2">
          <section className="min-w-0 space-y-2" aria-label={t("server.serverPart")}>
            <p className="text-sm font-medium text-foreground">{t("server.serverPart")}</p>
            <StatusChip status={{ kind: "health", value: health, tone: HEALTH_TONE[health] }} />
            <HealthLine server={server} health={health} />
            {role.manage && !localKind(server) && server.enabled ? (
              <Button size="sm" variant="secondary" isPending={checking} onPress={recheck}>
                {({ isPending }) => (
                  <>
                    {isPending ? <Spinner color="current" size="sm" /> : <RefreshCw size={14} aria-hidden />}
                    {t("server.step.recheck")}
                  </>
                )}
              </Button>
            ) : null}
          </section>
          <section className="min-w-0 space-y-2" aria-label={t("server.yourAccess")}>
            <p className="text-sm font-medium text-foreground">{t("server.yourAccess")}</p>
            {readiness ? (
              <>
                <StatusChip status={{ kind: "readiness", value: readiness.state, tone: READINESS_TONE[readiness.state] }} />
                <ReadinessLine server={server} readiness={readiness} />
                {shownStep.kind !== "none" ? (
                  <NextStepButton
                    server={server}
                    step={shownStep}
                    size="sm"
                    variant="secondary"
                    onChanged={onChanged}
                    onOpenConnection={() => onOpenTab("connection")}
                  />
                ) : null}
              </>
            ) : readinessFailed ? (
              <p className="text-xs text-muted">{t("server.readinessFailed")}</p>
            ) : (
              <div className="space-y-2" aria-busy="true">
                <Skeleton className="h-6 w-24 rounded-lg" />
                <Skeleton className="h-3.5 w-48 max-w-full rounded-lg" />
              </div>
            )}
          </section>
        </Card.Content>
      </Card>

      {server.enabled ? (
        <Card>
          <Card.Header className="flex-row flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <Card.Title>{t("server.endpoint")}</Card.Title>
              <Card.Description>{t("server.endpointHint")}</Card.Description>
            </div>
            <Button size="sm" variant="secondary" onPress={() => setSearchParams(connectParams({ kind: "server", serverId: server.id }))}>
              <PlugZap size={14} aria-hidden />
              {t("server.step.connectClient")}
            </Button>
          </Card.Header>
          <Card.Content className="space-y-2">
            <ServerEndpoint server={server} />
            {perCall ? <p className="text-xs break-words text-muted">{t("instances.choose.short")}</p> : null}
          </Card.Content>
        </Card>
      ) : null}

      <Card>
        <Card.Header className="flex-row flex-wrap items-start justify-between gap-3">
          <Card.Title>{t("server.details.title")}</Card.Title>
          {onEdit ? (
            <Button size="sm" variant="secondary" onPress={onEdit}>
              <Pencil size={14} aria-hidden />
              {t("server.menuItem", { action: "edit" })}
            </Button>
          ) : null}
        </Card.Header>
        <Card.Content>
          <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
            <div className="min-w-0">
              <dt className="text-xs text-muted">{t("server.details.kind")}</dt>
              <dd className="text-sm text-foreground">{t("server.kind", { kind: server.kind })}</dd>
            </div>
            {server.url ? (
              <div className="min-w-0">
                <dt className="text-xs text-muted">{t("form.url")}</dt>
                <dd className="font-mono text-xs break-all text-foreground">{server.url}</dd>
              </div>
            ) : null}
            {localKind(server) ? null : (
              <div className="min-w-0">
                <dt className="text-xs text-muted">{t("server.details.mode")}</dt>
                <dd className="flex flex-wrap items-center gap-2 text-sm text-foreground">
                  {t("form.credentialModeOption", { mode: server.credentialMode })}
                  <Button size="sm" variant="ghost" onPress={() => onOpenTab("connection")}>
                    {t("server.details.show", { tab: "connection" })}
                    <ArrowRight size={14} aria-hidden />
                  </Button>
                </dd>
              </div>
            )}
            <div className="min-w-0">
              <dt className="text-xs text-muted">{t("form.tools")}</dt>
              <dd className="flex flex-wrap items-center gap-2">
                <ServerTools server={server} />
                <Button size="sm" variant="ghost" onPress={() => onOpenTab("tools")}>
                  {t("server.details.show", { tab: "tools" })}
                  <ArrowRight size={14} aria-hidden />
                </Button>
              </dd>
            </div>
            {canRead ? (
              <div className="min-w-0">
                <dt className="text-xs text-muted">{t("list.columns", { column: "access" })}</dt>
                <dd className="flex flex-wrap items-center gap-2 text-sm text-foreground">
                  <span className="break-words">
                    {t("list.access", {
                      level: server.defaultAccess,
                      allowed: access.allowed,
                      first: access.first,
                      more: Math.max(access.allowed - 1, 0),
                    })}
                  </span>
                  <Button size="sm" variant="ghost" onPress={() => onOpenTab("access")}>
                    {t("server.details.show", { tab: "access" })}
                    <ArrowRight size={14} aria-hidden />
                  </Button>
                </dd>
              </div>
            ) : null}
            {instancesSupported(server) ? (
              <div className="min-w-0">
                <dt className="text-xs text-muted">{t("instances.title")}</dt>
                <dd className="flex flex-wrap items-center gap-2 text-sm text-foreground">
                  {server.instanceCount.total ? <InstanceChips server={server} /> : <span>{t("instances.none")}</span>}
                  <Button size="sm" variant="ghost" onPress={() => onOpenTab("instances")}>
                    {t("server.details.show", { tab: "instances" })}
                    <ArrowRight size={14} aria-hidden />
                  </Button>
                </dd>
              </div>
            ) : null}
            {server.kind === "remote" && server.era ? (
              <div className="min-w-0">
                <dt className="text-xs text-muted">{t("server.details.protocol")}</dt>
                <dd className="text-sm text-foreground">{t("protocol", { era: server.era, version: server.protocolVersion })}</dd>
              </div>
            ) : null}
          </dl>
        </Card.Content>
      </Card>
    </div>
  );
}
