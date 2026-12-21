"use client";

import { useId } from "react";
import { Button, Card, Chip } from "@heroui/react";
import { KeyRound, LogIn } from "lucide-react";
import { useTranslations } from "next-intl";
import { SectionLoading } from "@/components/console/page-status";
import { useActionData } from "@/lib/hooks/use-action-data";
import type { McpReadinessState, McpServerView } from "@/types/mcp";
import { mcpReadinessAction } from "../_action";
import ClientsList from "./clients-list";
import type { ConnectTarget } from "./connect-target";
import type { ConnectToken } from "./connect-token";
import SectionHeading from "./section-heading";

const READINESS_COLORS: Record<McpReadinessState, "success" | "warning" | "danger" | "default"> = {
  ready: "success",
  needs_my_credential: "warning",
  needs_scope: "warning",
  needs_company_credential: "warning",
  needs_shared_signin: "warning",
  no_tools: "default",
  person_only: "danger",
  not_available: "default",
};

function personalAction(state: McpReadinessState): "connected" | "more_access" | "required" {
  if (state === "ready") return "connected";
  return state === "needs_scope" ? "more_access" : "required";
}

function signinKey(server: McpServerView): string {
  const own = server.myCredential;
  return [
    server.id,
    server.updatedAt,
    own?.id ?? "",
    own?.enabled ? "on" : "off",
    own?.hasSecret ? "secret" : "",
    own?.oauth?.status ?? "",
  ].join(":");
}

function PersonalSignins({ servers, onPersonal }: { servers: McpServerView[]; onPersonal: (server: McpServerView) => void }) {
  const t = useTranslations("McpAccess.personal");
  const tMcp = useTranslations("Mcp");
  const headingId = useId();
  const readiness = useActionData(() => mcpReadinessAction({ serverIds: servers.map((server) => server.id) }));
  const states = new Map((readiness.data ?? []).map((item) => [item.serverId, item.state]));
  const granted = servers.filter((server) => {
    const state = states.get(server.id);
    return state !== undefined && state !== "not_available";
  });

  if (readiness.data && granted.length === 0) return null;
  if (readiness.error) return null;

  return (
    <section aria-labelledby={headingId} className="space-y-4">
      <SectionHeading id={headingId} title={t("title")} hint={t("hint")} />
      <Card>
        <Card.Content>
          {!readiness.data ? (
            <SectionLoading rows={2} />
          ) : (
            <ul className="flex flex-col divide-y divide-border">
              {granted.map((server) => {
                const state = states.get(server.id) ?? "not_available";
                const oauth = server.authType === "oauth" && server.oauthGrant === "authorization_code";
                const action = personalAction(state);
                return (
                  <li key={server.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium break-words text-foreground">{server.name}</span>
                        <Chip size="sm" variant="soft" color={READINESS_COLORS[state]}>
                          {t("state", { state })}
                        </Chip>
                      </div>
                      {server.description ? <p className="text-xs break-words text-muted">{server.description}</p> : null}
                    </div>
                    <Button size="sm" variant="secondary" onPress={() => onPersonal(server)}>
                      {oauth && action !== "connected" ? <LogIn size={14} aria-hidden /> : <KeyRound size={14} aria-hidden />}
                      {tMcp("personal.action", { state: action, auth: oauth ? "oauth" : "static" })}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </Card.Content>
      </Card>
    </section>
  );
}

export default function AccessTab({
  tokens,
  personalServers = [],
  onPersonal,
  onConnect,
}: {
  tokens: boolean;
  personalServers?: McpServerView[];
  onPersonal?: (server: McpServerView) => void;
  onConnect?: (target: ConnectTarget, token: ConnectToken) => void;
}) {
  return (
    <div className="space-y-10">
      <ClientsList tokens={tokens} onConnect={onConnect} />
      {personalServers.length && onPersonal ? (
        <PersonalSignins key={personalServers.map(signinKey).join("|")} servers={personalServers} onPersonal={onPersonal} />
      ) : null}
    </div>
  );
}
