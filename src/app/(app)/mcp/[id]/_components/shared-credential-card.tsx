"use client";

import { useState, useTransition } from "react";
import { Alert, Button, Card, Chip, Spinner, toast, useOverlayState } from "@heroui/react";
import { LogIn, LogOut, PlugZap } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import ConfirmDialog from "@/components/console/confirm-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import type { McpCredentialTestResult, McpServerView } from "@/types/mcp";
import { disconnectMcpOAuthAction, startMcpOAuthAction, testMcpCredentialAction } from "../../_action";
import { browserSignIn } from "../../_components/server-view";
import TestResult from "./test-result";

function authKind(server: McpServerView): "oauth" | "none" | "static" {
  if (server.authType === "oauth") return "oauth";
  return server.authType === "none" ? "none" : "static";
}

export default function SharedCredentialCard({
  server,
  manages,
  fallback = false,
  onChanged,
}: {
  server: McpServerView;
  manages: boolean;
  fallback?: boolean;
  onChanged: (server: McpServerView) => void;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  const showError = useErrorToast();
  const [result, setResult] = useState<McpCredentialTestResult | null>(null);
  const [testing, startTest] = useTransition();
  const [signing, startSigning] = useTransition();
  const signOutState = useOverlayState();
  const signIn = browserSignIn(server);
  const login = server.oauth;
  const kind = authKind(server);
  const when = login?.connectedAt ? format.dateTime(new Date(login.connectedAt), { dateStyle: "medium", timeStyle: "short" }) : "";

  function test() {
    startTest(async () => {
      const tested = await testMcpCredentialAction({ kind: "server", serverId: server.id });
      if (isActionFail(tested)) {
        showError(tested.error);
        return;
      }
      setResult(tested);
      if (server.credentialMode === "shared") {
        onChanged({
          ...server,
          lastError: tested.connected ? "" : tested.error,
          refreshedAt: tested.connected ? tested.checkedAt : server.refreshedAt,
          tools: tested.connected ? tested.tools : server.tools,
        });
      }
    });
  }

  function startSignIn() {
    startSigning(async () => {
      const started = await startMcpOAuthAction(server.id);
      if (isActionFail(started)) {
        showError(started.error);
        return;
      }
      window.location.assign(started.url);
    });
  }

  function signOut() {
    startSigning(async () => {
      const done = await disconnectMcpOAuthAction(server.id);
      if (isActionFail(done)) {
        showError(done.error);
        return;
      }
      onChanged(done.server);
      toast(t("oauth.signedOut"), { variant: "success" });
    });
  }

  return (
    <Card>
      <Card.Header>
        <Card.Title>{t("server.shared.title", { fallback: String(fallback) })}</Card.Title>
        <Card.Description>{t("server.shared.description", { auth: kind, grant: server.oauthGrant })}</Card.Description>
      </Card.Header>
      <Card.Content className="space-y-4">
        <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
          <div className="min-w-0">
            <dt className="text-xs text-muted">{t("form.authType")}</dt>
            <dd className="text-sm break-words text-foreground">{t("form.authOption", { type: server.authType })}</dd>
          </div>
          {kind === "oauth" ? (
            <div className="min-w-0">
              <dt className="text-xs text-muted">{t("server.shared.state")}</dt>
              <dd className="flex flex-wrap items-center gap-2 text-sm text-foreground">
                <Chip size="sm" variant="soft" color={login?.status === "active" ? (login.needsScope ? "warning" : "success") : "warning"}>
                  {t("oauth.state", { grant: server.oauthGrant, state: login?.status ?? "none", when })}
                </Chip>
              </dd>
            </div>
          ) : kind === "static" ? (
            <div className="min-w-0">
              <dt className="text-xs text-muted">{t("form.secret", { type: server.authType })}</dt>
              <dd className="text-sm text-foreground">{t("server.shared.secret", { stored: String(server.hasSecret) })}</dd>
            </div>
          ) : null}
        </dl>
        {login?.needsScope ? (
          <Alert status="warning">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>{t("oauth.needsScope", { scope: login.needsScope })}</Alert.Description>
            </Alert.Content>
          </Alert>
        ) : null}
        {result ? <TestResult result={result} signIn={signIn} /> : null}
        {manages ? null : <p className="text-sm text-muted">{t("server.shared.readOnly")}</p>}
      </Card.Content>
      {manages ? (
        <Card.Footer className="flex-wrap gap-2">
          {signIn ? (
            <Button
              variant={login?.status === "active" && !login.needsScope ? "secondary" : "primary"}
              isPending={signing}
              isDisabled={!server.enabled || testing}
              onPress={startSignIn}
            >
              {({ isPending }) => (
                <>
                  {isPending ? <Spinner color="current" size="sm" /> : <LogIn size={16} aria-hidden />}
                  {t("oauth.signIn", { again: login?.needsScope ? "more" : login ? "true" : "false" })}
                </>
              )}
            </Button>
          ) : null}
          {server.kind === "remote" ? (
            <Button variant="secondary" isPending={testing} isDisabled={!server.enabled || signing} onPress={test}>
              {({ isPending }) => (
                <>
                  {isPending ? <Spinner color="current" size="sm" /> : <PlugZap size={16} aria-hidden />}
                  {t("server.test")}
                </>
              )}
            </Button>
          ) : null}
          {signIn && login ? (
            <Button variant="ghost" isDisabled={signing || testing} onPress={signOutState.open}>
              <LogOut size={16} aria-hidden />
              {t("oauth.signOut")}
            </Button>
          ) : null}
        </Card.Footer>
      ) : null}
      <ConfirmDialog
        state={signOutState}
        status="warning"
        title={t("oauth.signOut")}
        description={t("oauth.signOutConfirm", { name: server.name })}
        confirmLabel={t("oauth.signOut")}
        cancelLabel={tCommon("cancel")}
        pending={signing}
        onConfirm={signOut}
      />
    </Card>
  );
}
