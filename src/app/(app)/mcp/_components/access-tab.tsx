"use client";

import { useId } from "react";
import { Button, Card } from "@heroui/react";
import { KeyRound, LogIn } from "lucide-react";
import { useTranslations } from "next-intl";
import type { McpServerView } from "@/types/mcp";
import type { ConnectTarget } from "./connect-target";
import type { ConnectToken } from "./connect-token";
import AppsTab from "./apps-tab";
import SectionHeading from "./section-heading";
import { PersonalStatusChip } from "./server-row";
import { personalStateOf } from "./server-view";
import TokensTab from "./tokens-tab";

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
  const t = useTranslations("Mcp");
  const headingId = useId();
  return (
    <div className="space-y-10">
      {personalServers.length && onPersonal ? (
        <section aria-labelledby={headingId} className="space-y-4">
          <SectionHeading id={headingId} title={t("personal.sectionTitle")} hint={t("personal.sectionHint")} />
          <Card>
            <Card.Content>
              <ul className="flex flex-col divide-y divide-border">
                {personalServers.map((server) => {
                  const state = personalStateOf(server) ?? "required";
                  const oauth = server.authType === "oauth" && server.oauthGrant === "authorization_code";
                  return (
                    <li key={server.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium break-words text-foreground">{server.name}</span>
                          <PersonalStatusChip state={state} />
                        </div>
                        {server.description ? <p className="text-xs break-words text-muted">{server.description}</p> : null}
                      </div>
                      <Button size="sm" variant="secondary" onPress={() => onPersonal(server)}>
                        {oauth && state !== "connected" ? <LogIn size={14} aria-hidden /> : <KeyRound size={14} aria-hidden />}
                        {t("personal.action", { state, auth: oauth ? "oauth" : "static" })}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </Card.Content>
          </Card>
        </section>
      ) : null}
      {tokens ? <TokensTab onConnect={onConnect} /> : null}
      <AppsTab />
    </div>
  );
}
