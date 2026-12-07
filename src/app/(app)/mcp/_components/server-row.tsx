"use client";

import { Chip } from "@heroui/react";
import { useTranslations } from "next-intl";
import EndpointLine from "./endpoint-line";
import { useOrigin } from "@/lib/hooks/use-origin";
import { mcpEndpointPath } from "@/lib/mcp/endpoint-paths";
import type { McpServerStatus, McpServerView } from "@/types/mcp";
import { accessOf, companyConnected, enabledTools, personalStateOf, type PersonalState } from "./server-view";

const STATUS_COLOR = {
  connected: "success",
  error: "danger",
  disabled: "default",
  unchecked: "warning",
  signin: "warning",
} as const satisfies Record<McpServerStatus, "success" | "danger" | "warning" | "default">;

const PERSONAL_COLOR = {
  connected: "success",
  more_access: "warning",
  expired: "danger",
  required: "warning",
} as const satisfies Record<PersonalState, "success" | "warning" | "danger">;

export function PersonalStatusChip({ state }: { state: PersonalState }) {
  const t = useTranslations("Mcp");
  return (
    <Chip size="sm" variant="soft" color={PERSONAL_COLOR[state]}>
      {t("personal.state", { state })}
    </Chip>
  );
}

export function ServerStatusChip({ server }: { server: McpServerView }) {
  const t = useTranslations("Mcp");
  const personal = server.enabled ? personalStateOf(server) : null;
  if (personal) return <PersonalStatusChip state={personal} />;
  return (
    <Chip size="sm" variant="soft" color={STATUS_COLOR[server.status]}>
      {t("status", { status: server.status })}
    </Chip>
  );
}

export function ServerStatusLine({ server }: { server: McpServerView }) {
  const t = useTranslations("Mcp");
  const personal = server.enabled ? personalStateOf(server) : null;
  if (personal) {
    if (personal === "more_access" && server.myCredential?.oauth?.needsScope) {
      return <p className="text-xs break-words text-warning">{t("oauth.needsScope", { scope: server.myCredential.oauth.needsScope })}</p>;
    }
    if (personal === "expired") return <p className="text-xs text-danger">{t("personal.expiredHint")}</p>;
    if (personal === "required") {
      return <p className="text-xs text-warning">{t("personal.hint", { auth: server.authType === "oauth" ? "oauth" : "static" })}</p>;
    }
    return null;
  }
  if (server.status === "error" && server.lastError) {
    return <p className="text-xs break-words text-danger">{t("errors.code", { code: server.lastError })}</p>;
  }
  if (server.status === "signin") return <p className="text-xs text-warning">{t("list.signInHint")}</p>;
  if (server.status === "disabled") return <p className="text-xs text-muted">{t("list.disabledHint")}</p>;
  return null;
}

export function hasStatusLine(server: McpServerView): boolean {
  const personal = server.enabled ? personalStateOf(server) : null;
  if (personal) return personal !== "connected";
  return (server.status === "error" && Boolean(server.lastError)) || server.status === "signin" || server.status === "disabled";
}

export function ServerEndpoint({ server }: { server: McpServerView }) {
  const t = useTranslations("Mcp");
  const origin = useOrigin();
  return (
    <EndpointLine url={`${origin}${mcpEndpointPath({ kind: "server", serverId: server.id })}`} copyLabel={t("list.copyEndpoint", { name: server.name })} />
  );
}

export function ServerStatus({ server }: { server: McpServerView }) {
  return (
    <div className="min-w-0 max-w-48 space-y-1">
      <ServerStatusChip server={server} />
      <ServerStatusLine server={server} />
    </div>
  );
}

export function ServerKindChips({ server }: { server: McpServerView }) {
  const t = useTranslations("Mcp");
  return (
    <>
      {server.kind === "hosted" ? (
        <Chip size="sm" variant="soft">
          {t("hosted")}
        </Chip>
      ) : null}
      {server.kind === "media" ? (
        <Chip size="sm" variant="soft">
          {t("media.badge")}
        </Chip>
      ) : null}
      {server.kind === "knowledge" ? (
        <Chip size="sm" variant="soft">
          {t("knowledge.badge")}
        </Chip>
      ) : null}
      {server.credentialMode === "person" ? (
        <Chip size="sm" variant="soft">
          {t("card.personal")}
        </Chip>
      ) : null}
      {server.template && server.credentialMode !== "person" ? (
        <Chip size="sm" variant="soft">
          {t("card.template")}
        </Chip>
      ) : null}
      {server.internal ? (
        <Chip size="sm" variant="soft">
          {t("internal")}
        </Chip>
      ) : null}
    </>
  );
}

export function ServerName({ server }: { server: McpServerView }) {
  return (
    <div className="min-w-0 space-y-1">
      <p className="text-sm font-medium break-words text-foreground">{server.name}</p>
      {server.description ? <p className="text-xs break-words text-muted">{server.description}</p> : null}
      <ServerEndpoint server={server} />
      <div className="flex flex-wrap gap-1 empty:hidden">
        <ServerKindChips server={server} />
      </div>
    </div>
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

export function ServerAccess({
  server,
  companyId,
  canRead = true,
}: {
  server: McpServerView;
  companyId: string | null;
  canRead?: boolean;
}) {
  const t = useTranslations("Mcp");
  const access = accessOf(server);
  const connected = companyConnected(server, companyId);
  const companyRequired =
    server.credentialMode === "company" ||
    (server.credentialMode === "person" && server.credentialFallback === "company");
  return (
    <div className="min-w-0 space-y-1">
      {canRead ? (
        <>
          <p className="text-sm break-words text-foreground">
            {t("list.access", {
              level: server.defaultAccess,
              allowed: access.allowed,
              first: access.first,
              more: Math.max(access.allowed - 1, 0),
            })}
          </p>
          {access.limits ? <p className="text-xs text-muted">{t("list.limits", { count: access.limits })}</p> : null}
          {server.credentialMode === "person" ? (
            <p className="text-xs text-muted">{t("personal.connections", { count: server.personalConnectionCount })}</p>
          ) : null}
          {companyRequired && companyId ? (
            <Chip size="sm" variant="soft" color={connected ? "success" : "warning"}>
              {connected ? t("install.connected") : t("install.missing")}
            </Chip>
          ) : null}
          {companyRequired && !companyId ? (
            <p className="text-xs text-muted">{t("install.companies", { count: server.installations.length })}</p>
          ) : null}
        </>
      ) : (
        <p className="text-sm text-muted">{t("personal.yourAccess")}</p>
      )}
    </div>
  );
}
