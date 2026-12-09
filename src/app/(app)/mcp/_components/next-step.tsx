"use client";

import { useTransition } from "react";
import { Button, buttonVariants, Spinner, toast } from "@heroui/react";
import { Building2, KeyRound, LogIn, PlugZap, Power, RefreshCw } from "lucide-react";
import { useTranslations } from "next-intl";
import CopyButton from "@/components/console/copy-button";
import { useErrorToast } from "@/components/console/use-error-toast";
import { Link } from "@/i18n/routing";
import { useOrigin } from "@/lib/hooks/use-origin";
import { setSearchParams } from "@/lib/hooks/use-search-param";
import { isActionFail } from "@/lib/http/action-result";
import type { ActionFail } from "@/types/actions";
import type { McpServerView } from "@/types/mcp";
import {
  refreshMcpServerAction,
  setMcpServerEnabledAction,
  startMcpOAuthAction,
  startPersonalMcpOAuthAction,
} from "../_action";
import { connectParams } from "./connect-target";
import type { NextStep } from "./server-view";

export function serverHref(id: string, tab?: string): string {
  return tab ? `/mcp/${encodeURIComponent(id)}?tab=${tab}` : `/mcp/${encodeURIComponent(id)}`;
}

export default function NextStepButton({
  server,
  step,
  size = "md",
  variant = "primary",
  fallback = null,
  onChanged,
  onOpenConnection,
}: {
  server: McpServerView;
  step: NextStep;
  size?: "sm" | "md";
  variant?: "primary" | "secondary";
  fallback?: "open" | null;
  onChanged: (server: McpServerView) => void;
  onOpenConnection: () => void;
}) {
  const t = useTranslations("Mcp");
  const showError = useErrorToast();
  const origin = useOrigin();
  const [pending, start] = useTransition();
  const iconSize = size === "sm" ? 14 : 16;

  function redirectTo(load: () => Promise<{ url: string } | ActionFail>) {
    start(async () => {
      const result = await load();
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      window.location.assign(result.url);
    });
  }

  function enable() {
    start(async () => {
      const result = await setMcpServerEnabledAction({ id: server.id, enabled: true });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onChanged(result.server);
      toast(t("list.toggled", { enabled: "true" }), { variant: "success" });
    });
  }

  function recheck() {
    start(async () => {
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

  function button(label: string, Icon: typeof LogIn, onPress: () => void) {
    return (
      <Button size={size} variant={variant} isPending={pending} onPress={onPress}>
        {({ isPending }) => (
          <>
            {isPending ? <Spinner color="current" size="sm" /> : <Icon size={iconSize} aria-hidden />}
            {label}
          </>
        )}
      </Button>
    );
  }

  if (step.kind === "enable") return button(t("server.step.enable"), Power, enable);
  if (step.kind === "recheck") return button(t("server.step.recheck"), RefreshCw, recheck);
  if (step.kind === "shared_signin") {
    return button(t("server.step.signIn", { again: step.again, name: server.name }), LogIn, () =>
      redirectTo(() => startMcpOAuthAction(server.id)),
    );
  }
  if (step.kind === "setup_companies") return button(t("server.step.setupCompanies"), Building2, onOpenConnection);
  if (step.kind === "company_setup") {
    return button(t("server.step.companySetup", { auth: step.auth }), step.auth === "oauth" ? LogIn : KeyRound, onOpenConnection);
  }
  if (step.kind === "personal") {
    if (step.auth === "static") return button(t("server.step.personal", { auth: "static", again: "false", name: server.name }), KeyRound, onOpenConnection);
    return button(t("server.step.personal", { auth: "oauth", again: String(step.again), name: server.name }), LogIn, () =>
      redirectTo(() => startPersonalMcpOAuthAction(server.id)),
    );
  }
  if (step.kind === "ask") {
    return (
      <CopyButton
        showLabel
        variant="secondary"
        label={t("server.step.ask", { who: step.who })}
        text={t("server.askMessage", { name: server.name, url: `${origin}${serverHref(server.id)}` })}
      />
    );
  }
  if (step.kind === "connect_client") {
    return button(t("server.step.connectClient"), PlugZap, () => setSearchParams(connectParams({ kind: "server", serverId: server.id })));
  }
  if (fallback === "open") {
    return (
      <Link href={serverHref(server.id)} className={buttonVariants({ size, variant: "secondary" })}>
        {t("server.step.open")}
      </Link>
    );
  }
  return null;
}
