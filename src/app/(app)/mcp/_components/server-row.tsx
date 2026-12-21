"use client";

import { Chip, Skeleton } from "@heroui/react";
import { useFormatter, useTranslations } from "next-intl";
import { useOrigin } from "@/lib/hooks/use-origin";
import { mcpEndpointPath } from "@/lib/mcp/endpoint-paths";
import type { McpReadiness, McpServerView } from "@/types/mcp";
import EndpointLine from "./endpoint-line";
import { enabledTools, healthOf, PERSONAL_TONE, signInKindOf, type PersonalState, type RowStatus, type ServerHealth } from "./server-view";

export function PersonalStatusChip({ state }: { state: PersonalState }) {
  const t = useTranslations("Mcp");
  return (
    <Chip size="sm" variant="soft" color={PERSONAL_TONE[state]}>
      {t("personal.state", { state })}
    </Chip>
  );
}

export function KindChip({ server }: { server: Pick<McpServerView, "kind"> }) {
  const t = useTranslations("Mcp.server");
  return (
    <Chip size="sm" variant="soft">
      {t("kind", { kind: server.kind })}
    </Chip>
  );
}

export function InstanceChips({ server }: { server: Pick<McpServerView, "instanceCount"> }) {
  const t = useTranslations("Mcp");
  const { total, failing } = server.instanceCount;
  if (total === 0) return null;
  return (
    <>
      <Chip size="sm" variant="soft">
        {t("instances.count", { count: total })}
      </Chip>
      {failing ? (
        <Chip size="sm" variant="soft" color="danger">
          {t("instances.failing", { count: failing })}
        </Chip>
      ) : null}
    </>
  );
}

export function StatusChip({ status }: { status: RowStatus }) {
  const t = useTranslations("Mcp.server");
  if (status.kind === "pending") return <Skeleton className="h-6 w-24 rounded-lg" />;
  return (
    <Chip size="sm" variant="soft" color={status.tone}>
      {status.kind === "health" ? t("health", { health: status.value }) : t("readiness", { state: status.value })}
    </Chip>
  );
}

export function HealthLine({ server, health }: { server: McpServerView; health: ServerHealth }) {
  const t = useTranslations("Mcp");
  const format = useFormatter();
  if (health === "error") {
    return <p className="text-xs break-words text-danger">{t("errors.code", { code: server.lastError })}</p>;
  }
  const when = server.refreshedAt ? format.dateTime(new Date(server.refreshedAt), { dateStyle: "medium", timeStyle: "short" }) : "";
  return <p className="text-xs break-words text-muted">{t("server.healthLine", { health, when })}</p>;
}

export function ReadinessLine({ server, readiness }: { server: McpServerView; readiness: McpReadiness }) {
  const t = useTranslations("Mcp.server");
  return (
    <p className="text-xs break-words text-muted">
      {t("readinessLine", {
        state: readiness.state,
        auth: readiness.server?.signIn ?? signInKindOf(server),
        count: readiness.grant?.toolCount ?? 0,
      })}
    </p>
  );
}

export function StatusCell({ server, status, readiness }: { server: McpServerView; status: RowStatus; readiness: McpReadiness | null }) {
  return (
    <div className="min-w-0 max-w-64 space-y-1">
      <StatusChip status={status} />
      {status.kind === "health" ? <HealthLine server={server} health={healthOf(server)} /> : null}
      {status.kind === "readiness" && readiness ? <ReadinessLine server={server} readiness={readiness} /> : null}
    </div>
  );
}

export function ServerEndpoint({ server }: { server: Pick<McpServerView, "id" | "name"> }) {
  const t = useTranslations("Mcp");
  const origin = useOrigin();
  return (
    <EndpointLine
      url={`${origin}${mcpEndpointPath({ kind: "server", serverId: server.id })}`}
      copyLabel={t("list.copyEndpoint", { name: server.name })}
    />
  );
}

export function ServerTools({ server }: { server: McpServerView }) {
  const t = useTranslations("Mcp");
  return (
    <span className="text-sm tabular-nums text-foreground">
      {server.toolsRestricted
        ? t("allowedCount", { allowed: enabledTools(server), count: server.tools.length })
        : t("toolCount", { count: server.tools.length })}
    </span>
  );
}
