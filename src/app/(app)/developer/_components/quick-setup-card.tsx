"use client";

import { useState } from "react";
import { Alert, Button, Card, Disclosure, Spinner, Surface } from "@heroui/react";
import { Clock, Download, FileCode2, ShieldCheck, Terminal, WandSparkles } from "lucide-react";
import { useTranslations } from "next-intl";
import CopyButton from "@/components/console/copy-button";
import IconTile from "@/components/console/icon-tile";
import { useErrorToast } from "@/components/console/use-error-toast";
import { type ConnectShell } from "@/components/connect/connect-guides";
import { downloadFile, ShellTabs } from "@/components/connect/connect-parts";
import { useClock } from "@/lib/hooks/use-clock";
import { isActionFail, settleAction } from "@/lib/http/action-result";
import { buildToolConfigs } from "@/lib/tool-setup/configs";
import {
  type ConnectMcpTarget,
  type CreatedSetupTicket,
  type SetupMcpAuth,
  type SetupMcpTargetRef,
  type SetupMode,
  type SetupPlan,
  type SetupRoute,
  type SetupShell,
  type SetupTool,
} from "@/lib/tool-setup/manifest";
import { renderSetupScript } from "@/lib/tool-setup/scripts";
import { createSetupTicketAction } from "../_action";

const FALLBACK_ORIGIN = "http://localhost:3000";

function toTargetRef(target: ConnectMcpTarget): SetupMcpTargetRef {
  if (target.kind === "server") return { kind: "server", serverId: target.serverId };
  if (target.kind === "kb") return { kind: "kb", storeId: target.storeId };
  return { kind: "system" };
}

function scriptMimeType(shell: SetupShell): string {
  return shell === "sh" ? "text/x-shellscript; charset=utf-8" : "text/plain; charset=utf-8";
}

export default function QuickSetupCard({
  tool,
  toolName,
  origin,
  route,
  apiKey,
  model,
  models,
  shell,
  onShellChange,
  mcpTargets,
  mcpAuth,
  mcpToken,
}: {
  tool: SetupTool;
  toolName: string;
  origin: string;
  route: SetupRoute;
  apiKey: string;
  model: string;
  models: readonly string[];
  shell: ConnectShell;
  onShellChange: (shell: ConnectShell) => void;
  mcpTargets: readonly ConnectMcpTarget[];
  mcpAuth: SetupMcpAuth;
  mcpToken: string;
}) {
  const t = useTranslations("Connect.quickSetup");
  const tCommon = useTranslations("Common");
  const showError = useErrorToast();
  const now = useClock(1000);
  const [pending, setPending] = useState(false);
  const [generated, setGenerated] = useState<{ fingerprint: string; ticket: CreatedSetupTicket } | null>(null);

  const mode: SetupMode = mcpTargets.length > 0 ? "combined" : "llm";
  const setupShell: SetupShell = shell === "windows" ? "ps1" : "sh";
  const effectiveOrigin = origin || FALLBACK_ORIGIN;
  const trimmedKey = apiKey.trim();
  const trimmedToken = mcpToken.trim();

  const plan: SetupPlan = {
    tool,
    mode,
    llm: {
      route,
      origin: effectiveOrigin,
      ...(trimmedKey ? { apiKey: trimmedKey } : {}),
      ...(model ? { model } : {}),
      ...(models.length ? { models: [...models] } : {}),
      disableGatewayMcp: mode === "combined",
    },
    ...(mcpTargets.length > 0
      ? {
          mcp: {
            auth: mcpAuth,
            ...(mcpAuth === "token" && trimmedToken
              ? { token: trimmedToken }
              : mcpAuth === "apiKey" && trimmedKey
                ? { token: trimmedKey }
                : {}),
            entries: mcpTargets.map((target) => ({
              name: target.name,
              title: target.title,
              url: `${effectiveOrigin}${target.path}`,
            })),
          },
        }
      : {}),
  };

  const fingerprint = JSON.stringify({
    tool,
    mode,
    route,
    origin: effectiveOrigin,
    key: trimmedKey,
    model,
    models,
    mcpIds: mcpTargets.map((target) => target.id),
    mcpAuth,
    mcpToken: trimmedToken,
  });

  const activeTicket = generated && generated.fingerprint === fingerprint ? generated.ticket : null;
  const localScript = renderSetupScript(plan, setupShell);
  const configs = buildToolConfigs(plan);
  const scriptText = activeTicket ? (setupShell === "sh" ? activeTicket.scriptSh : activeTicket.scriptPs1) : localScript;
  const commandText = activeTicket ? (setupShell === "sh" ? activeTicket.commandSh : activeTicket.commandPs1) : "";
  const scriptFileName = `llmhub-setup-${tool}.${setupShell}`;

  const remainingSeconds = activeTicket
    ? Math.max(0, Math.ceil((new Date(activeTicket.expiresAt).getTime() - now.getTime()) / 1000))
    : 0;
  const remainingMinutes = Math.floor(remainingSeconds / 60);
  const remainingSecPart = remainingSeconds % 60;
  const expired = Boolean(activeTicket && remainingSeconds <= 0);

  async function generateCommand() {
    if (pending) return;
    setPending(true);
    const result = await settleAction(() =>
      createSetupTicketAction({
        tool,
        mode,
        origin: effectiveOrigin,
        llm: {
          route,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
          ...(model ? { model } : {}),
          ...(models.length ? { models: [...models] } : {}),
          disableGatewayMcp: mode === "combined",
        },
        ...(mcpTargets.length > 0
          ? {
              mcp: {
                auth: mcpAuth,
                ...(mcpAuth === "token" && trimmedToken
                  ? { token: trimmedToken }
                  : mcpAuth === "apiKey" && trimmedKey
                    ? { token: trimmedKey }
                    : {}),
                targets: mcpTargets.map(toTargetRef),
              },
            }
          : {}),
      }),
    );
    setPending(false);
    if (isActionFail(result)) {
      showError(result.error);
      return;
    }
    setGenerated({ fingerprint, ticket: result });
  }

  return (
    <Card variant="secondary" className="min-w-0 gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-56 items-start gap-3">
          <IconTile icon={Terminal} size="sm" tone="accent" />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-sm font-semibold text-foreground">{t("title")}</p>
            <p className="text-xs text-muted">{t("description", { tool: toolName, mode, count: mcpTargets.length })}</p>
          </div>
        </div>
        <ShellTabs shell={shell} onChange={onShellChange} />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" isPending={pending} onPress={generateCommand}>
          {({ isPending }) => (
            <>
              {isPending ? <Spinner color="current" size="sm" /> : <WandSparkles size={14} aria-hidden />}
              {activeTicket ? t("regenerate") : t("generate")}
            </>
          )}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onPress={() => downloadFile(scriptFileName, scriptText, scriptMimeType(setupShell))}
        >
          <Download size={14} aria-hidden />
          {t("downloadScript")}
        </Button>
        {configs.map((config) => (
          <Button
            key={config.id}
            size="sm"
            variant="secondary"
            onPress={() => downloadFile(config.fileName, config.content, config.mimeType)}
          >
            <FileCode2 size={14} aria-hidden />
            {t("downloadConfig", { file: config.fileName })}
          </Button>
        ))}
      </div>

      {activeTicket ? (
        <div className="space-y-2">
          {expired ? (
            <Alert status="warning">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Description>{t("expired")}</Alert.Description>
              </Alert.Content>
            </Alert>
          ) : (
            <>
              <Surface variant="tertiary" className="min-w-0 rounded-xl">
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-2">
                  <span className="text-xs font-medium text-muted">{t("commandFile")}</span>
                  <CopyButton text={commandText} label={tCommon("copy")} showLabel />
                </div>
                <div className="overflow-x-auto px-4 pt-1 pb-4">
                  <pre className="font-mono text-xs leading-relaxed whitespace-pre">{commandText}</pre>
                </div>
              </Surface>
              <p className="flex items-center gap-1.5 text-xs text-muted tabular-nums">
                <Clock size={14} aria-hidden className="shrink-0" />
                <span>{t("expiresIn", { minutes: remainingMinutes, seconds: remainingSecPart })}</span>
              </p>
              <p className="text-xs text-muted">{t("downloadHint", { shell: setupShell })}</p>
            </>
          )}
        </div>
      ) : null}

      <div className="space-y-1.5 text-xs text-muted">
        <p className="flex items-start gap-1.5">
          <ShieldCheck size={14} aria-hidden className="mt-0.5 shrink-0" />
          <span>{t("backupNote")}</span>
        </p>
        {mode === "combined" ? <p>{t("combinedOptOut")}</p> : null}
      </div>

      <Disclosure>
        <Disclosure.Heading className="min-w-0">
          <Disclosure.Trigger className="flex w-full min-w-0 items-center justify-between gap-2 py-1 text-left text-xs font-medium text-foreground">
            <span>{t("inspect")}</span>
            <Disclosure.Indicator />
          </Disclosure.Trigger>
        </Disclosure.Heading>
        <Disclosure.Content>
          <Disclosure.Body className="pt-2">
            <Surface variant="tertiary" className="min-w-0 rounded-xl">
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-2">
                <code className="min-w-0 font-mono text-xs break-words text-muted">{scriptFileName}</code>
                <div className="flex flex-wrap items-center gap-1">
                  <Button
                    size="sm"
                    variant="ghost"
                    onPress={() => downloadFile(scriptFileName, scriptText, scriptMimeType(setupShell))}
                  >
                    <Download size={14} aria-hidden />
                    {t("downloadScript")}
                  </Button>
                  <CopyButton text={scriptText} label={tCommon("copy")} showLabel />
                </div>
              </div>
              <div className="max-h-72 overflow-x-auto overflow-y-auto px-4 pt-1 pb-4">
                <pre className="font-mono text-xs leading-relaxed whitespace-pre">{scriptText}</pre>
              </div>
            </Surface>
          </Disclosure.Body>
        </Disclosure.Content>
      </Disclosure>
    </Card>
  );
}
