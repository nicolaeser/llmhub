"use client";

import { useState, useTransition } from "react";
import { Button, Card, Description, Label, ListBox, Select, toast, useOverlayState } from "@heroui/react";
import { KeyRound } from "lucide-react";
import { useTranslations } from "next-intl";
import ChoiceCards from "@/components/console/choice-cards";
import ConfirmDialog from "@/components/console/confirm-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import { MCP_CREDENTIAL_FALLBACKS, MCP_CREDENTIAL_MODES } from "@/schemas/mcp";
import type { McpCapabilities, McpCredentialFallback, McpCredentialMode, McpServerView } from "@/types/mcp";
import { changeMcpCredentialModeAction } from "../../_action";
import { localKind, modeChoiceOf, sameMode, type ModeChoice } from "../../_components/server-view";
import AuthDialog from "./auth-dialog";
import CompanyCredentials from "./company-credentials";
import PersonalCredentialCard from "./personal-credential-card";
import PinnedEndpoints from "./pinned-endpoints";
import SharedCredentialCard from "./shared-credential-card";

export type ConnectionAccess = {
  manages: boolean;
  canAssign: boolean;
  canRead: boolean;
  canConnectPersonal: boolean;
  companies: { id: string; alias: string }[];
  redirectUri: string;
  capabilities: McpCapabilities;
};

export default function ConnectionTab({
  server,
  access,
  onChanged,
  onOpenInstances,
}: {
  server: McpServerView;
  access: ConnectionAccess;
  onChanged: (server: McpServerView) => void;
  onOpenInstances: () => void;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const showError = useErrorToast();
  const [proposal, setProposal] = useState<ModeChoice | null>(null);
  const [authKey, setAuthKey] = useState(0);
  const [pending, start] = useTransition();
  const confirmState = useOverlayState();
  const authState = useOverlayState();
  const current = modeChoiceOf(server);
  const { manages } = access;

  if (localKind(server)) {
    return (
      <Card>
        <Card.Header>
          <Card.Title>{t("server.connection.question")}</Card.Title>
          <Card.Description>{t("server.connection.local", { kind: server.kind })}</Card.Description>
        </Card.Header>
      </Card>
    );
  }

  function propose(next: ModeChoice) {
    if (sameMode(next, current)) return;
    setProposal(next);
    confirmState.open();
  }

  function chooseMode(mode: McpCredentialMode) {
    propose({ credentialMode: mode, credentialFallback: mode === "person" ? current.credentialFallback : "none" });
  }

  function chooseFallback(fallback: McpCredentialFallback) {
    propose({ credentialMode: "person", credentialFallback: fallback });
  }

  function apply() {
    if (!proposal) return;
    start(async () => {
      const result = await changeMcpCredentialModeAction({ id: server.id, ...proposal });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onChanged(result.server);
      setProposal(null);
      toast(t("server.connection.saved"), { variant: "success" });
    });
  }

  const person = server.credentialMode === "person";
  const shared = server.credentialMode === "shared" || (person && server.credentialFallback === "shared");
  const company = server.credentialMode === "company" || (person && server.credentialFallback === "company");

  return (
    <div className="space-y-5">
      <Card>
        <Card.Header className="flex-row flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <Card.Title>{t("server.connection.question")}</Card.Title>
            <Card.Description>
              {manages ? t("server.connection.hint") : t("server.connection.readOnly", { mode: server.credentialMode })}
            </Card.Description>
          </div>
          {manages ? (
            <Button
              size="sm"
              variant="secondary"
              onPress={() => {
                setAuthKey((n) => n + 1);
                authState.open();
              }}
            >
              <KeyRound size={14} aria-hidden />
              {t("server.connection.editAuth")}
            </Button>
          ) : null}
        </Card.Header>
        {manages ? (
          <Card.Content className="space-y-4">
            <ChoiceCards
              label={t("form.credentialMode")}
              value={server.credentialMode}
              options={MCP_CREDENTIAL_MODES.map((mode) => ({
                id: mode,
                label: t("form.credentialModeOption", { mode }),
                hint: t("server.connection.modeHint", { mode }),
              }))}
              onChange={chooseMode}
              isDisabled={pending}
            />
            {person ? (
              <Select
                className="w-full sm:max-w-md"
                selectedKey={server.credentialFallback}
                onSelectionChange={(key) => {
                  const next = MCP_CREDENTIAL_FALLBACKS.find((fallback) => fallback === String(key));
                  if (next) chooseFallback(next);
                }}
                isDisabled={pending}
              >
                <Label>{t("form.credentialFallback")}</Label>
                <Select.Trigger>
                  <Select.Value />
                  <Select.Indicator />
                </Select.Trigger>
                <Select.Popover>
                  <ListBox aria-label={t("form.credentialFallback")}>
                    {MCP_CREDENTIAL_FALLBACKS.map((fallback) => (
                      <ListBox.Item key={fallback} id={fallback} textValue={t("form.credentialFallbackOption", { fallback })}>
                        {t("form.credentialFallbackOption", { fallback })}
                        <ListBox.ItemIndicator />
                      </ListBox.Item>
                    ))}
                  </ListBox>
                </Select.Popover>
                <Description>{t("form.credentialFallbackHint", { fallback: server.credentialFallback })}</Description>
              </Select>
            ) : null}
          </Card.Content>
        ) : null}
      </Card>
      {person ? (
        <PersonalCredentialCard
          key={`${server.id}:${server.myCredential?.id ?? "none"}:${server.myCredential?.authType ?? ""}`}
          server={server}
          canConnect={access.canConnectPersonal}
          canRead={access.canRead}
          onChanged={onChanged}
        />
      ) : null}
      {shared ? <SharedCredentialCard server={server} manages={manages} fallback={person} onChanged={onChanged} /> : null}
      {company ? (
        <CompanyCredentials
          server={server}
          companies={access.companies}
          capabilities={access.capabilities}
          canAssign={access.canAssign}
          canRead={access.canRead}
          fallback={person}
          onChanged={onChanged}
        />
      ) : null}
      {server.instanceCount.enabled > 0 ? <PinnedEndpoints server={server} onOpenInstances={onOpenInstances} /> : null}
      {manages ? (
        <>
          <ConfirmDialog
            state={confirmState}
            status="warning"
            title={t("server.connection.confirmTitle")}
            description={
              proposal
                ? t("server.connection.confirm", { mode: proposal.credentialMode, fallback: proposal.credentialFallback })
                : undefined
            }
            confirmLabel={t("server.connection.confirmAction")}
            cancelLabel={tCommon("cancel")}
            pending={pending}
            onConfirm={apply}
          />
          <AuthDialog key={`auth-${authKey}`} state={authState} server={server} redirectUri={access.redirectUri} onSaved={onChanged} />
        </>
      ) : null}
    </div>
  );
}
