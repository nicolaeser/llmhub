"use client";

import { useState, useTransition } from "react";
import { Button, Spinner, toast, type useOverlayState } from "@heroui/react";
import { KeyRound, PlugZap } from "lucide-react";
import { useTranslations } from "next-intl";
import FormDialog from "@/components/console/form-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import { authNameValid } from "@/schemas/mcp";
import type { McpProbeResult, McpServerView } from "@/types/mcp";
import { probeMcpServerAction, updateMcpServerAction } from "../../_action";
import ServerAuthFields, { type ServerAuth } from "../../_components/server-auth-fields";
import { secretNeeded } from "../../_components/server-dialog";
import { serverInputOf } from "../../_components/server-view";
import TestResult from "./test-result";

export default function AuthDialog({
  state,
  server,
  redirectUri,
  onSaved,
}: {
  state: ReturnType<typeof useOverlayState>;
  server: McpServerView;
  redirectUri: string;
  onSaved: (server: McpServerView) => void;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const showError = useErrorToast();
  const [auth, setAuth] = useState<ServerAuth>({
    authType: server.authType,
    authHeader: server.authHeader,
    secret: "",
    oauthGrant: server.oauthGrant,
    oauthClientId: server.oauthClientId,
    oauthScopes: server.oauthScopes,
    credentialMode: server.credentialMode,
    credentialFallback: server.credentialFallback,
  });
  const [probe, setProbe] = useState<McpProbeResult | null>(null);
  const [testing, startTest] = useTransition();
  const [saving, startSave] = useTransition();
  const { authType, authHeader, secret, oauthGrant, oauthClientId, oauthScopes, credentialMode, credentialFallback } = auth;
  const hosted = server.kind === "hosted";
  const oauth = authType === "oauth";
  const keepsSecret = server.hasSecret && server.authType === authType;
  const secretRequired = secretNeeded(authType, oauthGrant, credentialMode, credentialFallback);
  const needsSecret = secretRequired && !secret.trim() && !keepsSecret;
  const basicPerCaller =
    authType === "basic" && (credentialMode === "company" || (credentialMode === "person" && credentialFallback !== "shared"));
  const headerValid = (basicPerCaller && authHeader.trim() === "") || authNameValid(authType, authHeader);
  const clientValid = !oauth || oauthGrant !== "client_credentials" || (credentialMode !== "person" && oauthClientId.trim() !== "");
  const pending = testing || saving;
  const patch = {
    authType,
    authHeader: authHeader.trim(),
    secret,
    oauthGrant,
    oauthClientId: oauthClientId.trim(),
    oauthScopes: oauthScopes.trim(),
  };

  function test() {
    startTest(async () => {
      const result = await probeMcpServerAction({ id: server.id, url: server.url, internal: server.internal, ...patch });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      setProbe(result);
    });
  }

  function save(close: () => void) {
    startSave(async () => {
      const result = await updateMcpServerAction(serverInputOf(server, patch));
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onSaved(result.server);
      toast(t("form.saved", { mode: "edit" }), { variant: "success" });
      if (result.server.status === "signin" && result.server.credentialMode === "shared") toast(t("form.signInNext"));
      else if (result.server.lastError) toast.danger(t("errors.code", { code: result.server.lastError }));
      close();
    });
  }

  return (
    <FormDialog
      state={state}
      size="lg"
      icon={KeyRound}
      title={t("server.authDialog.title", { name: server.name })}
      description={t("server.authDialog.description")}
      submitLabel={tCommon("save")}
      pending={saving}
      isSubmitDisabled={testing || !headerValid || !clientValid || needsSecret}
      onSubmit={save}
    >
      <ServerAuthFields
        value={auth}
        onChange={(next) => {
          setProbe(null);
          setAuth((current) => ({ ...current, ...next }));
        }}
        hosted={hosted}
        keepsSecret={keepsSecret}
        secretRequired={secretRequired}
        headerValid={headerValid}
        redirectUri={redirectUri}
        isDisabled={pending}
        showMode={false}
      />
      {hosted ? null : (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" isPending={testing} isDisabled={saving || !headerValid || !clientValid} onPress={test}>
            {({ isPending }) => (
              <>
                {isPending ? <Spinner color="current" size="sm" /> : <PlugZap size={14} aria-hidden />}
                {t("server.test")}
              </>
            )}
          </Button>
        </div>
      )}
      {probe ? <TestResult result={probe} signIn={oauth && oauthGrant === "authorization_code"} /> : null}
    </FormDialog>
  );
}
