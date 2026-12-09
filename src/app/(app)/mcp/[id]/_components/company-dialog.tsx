"use client";

import { useState, useTransition } from "react";
import {
  Button,
  Card,
  Description,
  Input,
  Label,
  ListBox,
  Select,
  Spinner,
  Switch,
  TextField,
  toast,
  type useOverlayState,
} from "@heroui/react";
import { Building2, LogIn, LogOut, PlugZap } from "lucide-react";
import { useTranslations } from "next-intl";
import FormDialog from "@/components/console/form-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import { MCP_AUTH_TYPES, MCP_RULE_ACCESS, MCP_STATIC_AUTH_TYPES, authNameValid, authUsesName, installedAuthName } from "@/schemas/mcp";
import type { McpAuthType, McpCredentialTestResult, McpRuleAccess, McpServerView } from "@/types/mcp";
import {
  disconnectInstallationOAuthAction,
  saveMcpInstallationAction,
  startInstallationOAuthAction,
  testMcpCredentialAction,
} from "../../_action";
import { browserSignIn, companyRuleOf } from "../../_components/server-view";
import TestResult from "./test-result";

function installAuth(value: string | undefined, oauth: boolean): McpAuthType {
  if (value === "oauth") return oauth ? "oauth" : "bearer";
  return MCP_STATIC_AUTH_TYPES.find((type) => type === value) ?? "bearer";
}

function urlOk(baseUrl: string): boolean {
  return baseUrl.trim() === "" || /^https?:\/\//.test(baseUrl.trim());
}

export default function CompanyDialog({
  state,
  server,
  company,
  canAssign,
  onSaved,
}: {
  state: ReturnType<typeof useOverlayState>;
  server: McpServerView;
  company: { id: string; alias: string };
  canAssign: boolean;
  onSaved: (server: McpServerView) => void;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const showError = useErrorToast();
  const oauth = browserSignIn(server);
  const authTypes = oauth ? MCP_AUTH_TYPES : MCP_STATIC_AUTH_TYPES;
  const current = server.installations.find((row) => row.orgId === company.id) ?? null;
  const initialAccess = companyRuleOf(server, company.id)?.access ?? "inherit";
  const [enabled, setEnabled] = useState(current?.enabled ?? true);
  const [baseUrl, setBaseUrl] = useState(current?.baseUrl ?? "");
  const [authType, setAuthType] = useState<McpAuthType>(installAuth(current?.authType ?? server.authType, oauth));
  const [authHeader, setAuthHeader] = useState(current?.authHeader ?? "");
  const [secret, setSecret] = useState("");
  const [access, setAccess] = useState<McpRuleAccess>(initialAccess);
  const [result, setResult] = useState<McpCredentialTestResult | null>(null);
  const [saving, startSave] = useTransition();
  const [testing, startTest] = useTransition();
  const [signing, startSigning] = useTransition();
  const keepsSecret = Boolean(current?.hasSecret && current.authType === authType);
  const usesSecret = authType !== "none" && authType !== "oauth";
  const needsSecret = enabled && usesSecret && !secret.trim() && !keepsSecret;
  const defaultName = installedAuthName(authType, "", server);
  const fieldsOk = authNameValid(authType, authHeader.trim() || defaultName) && urlOk(baseUrl) && !needsSecret;
  const savedOAuth = current?.authType === "oauth";
  const login = savedOAuth ? (current?.oauth ?? null) : null;
  const busy = saving || testing || signing;

  function redirectToSignIn() {
    startSigning(async () => {
      const started = await startInstallationOAuthAction({ serverId: server.id, orgId: company.id });
      if (isActionFail(started)) {
        showError(started.error);
        return;
      }
      window.location.assign(started.url);
    });
  }

  function signOut() {
    startSigning(async () => {
      const done = await disconnectInstallationOAuthAction({ serverId: server.id, orgId: company.id });
      if (isActionFail(done)) {
        showError(done.error);
        return;
      }
      onSaved(done.server);
      toast(t("oauth.signedOut"), { variant: "success" });
    });
  }

  function test() {
    startTest(async () => {
      const tested = await testMcpCredentialAction(
        authType === "oauth"
          ? { kind: "installation", serverId: server.id, orgId: company.id }
          : {
              kind: "installation",
              serverId: server.id,
              orgId: company.id,
              draft: { authType, authHeader: authHeader.trim(), secret, baseUrl: baseUrl.trim() },
            },
      );
      if (isActionFail(tested)) {
        showError(tested.error);
        return;
      }
      setResult(tested);
    });
  }

  function save(close: () => void) {
    startSave(async () => {
      const saved = await saveMcpInstallationAction({
        serverId: server.id,
        orgId: company.id,
        enabled,
        baseUrl: baseUrl.trim(),
        authType,
        authHeader: authHeader.trim(),
        secret,
        ...(canAssign && access !== initialAccess ? { companyAccess: access } : {}),
      });
      if (isActionFail(saved)) {
        showError(saved.error);
        return;
      }
      onSaved(saved.server);
      const signedIn = saved.server.installations.find((row) => row.orgId === company.id)?.oauth?.status === "active";
      if (authType === "oauth" && enabled && !signedIn) {
        const started = await startInstallationOAuthAction({ serverId: server.id, orgId: company.id });
        if (!isActionFail(started)) {
          window.location.assign(started.url);
          return;
        }
        showError(started.error);
      }
      toast(t("server.companyDialog.saved"), { variant: "success" });
      if (saved.test && !saved.test.connected) toast.danger(t("errors.code", { code: saved.test.error }));
      close();
    });
  }

  return (
    <FormDialog
      state={state}
      size="lg"
      icon={Building2}
      title={t("server.companyDialog.title", { name: server.name, company: company.alias })}
      description={t("server.companyDialog.description")}
      submitLabel={tCommon("save")}
      pending={saving}
      isSubmitDisabled={!fieldsOk || testing || signing}
      onSubmit={save}
    >
      <Switch isSelected={enabled} onChange={setEnabled} isDisabled={busy}>
        <Switch.Content>
          <Switch.Control>
            <Switch.Thumb />
          </Switch.Control>
          <Label>{t("install.enabled")}</Label>
        </Switch.Content>
        <Description>{t("install.enabledHint")}</Description>
      </Switch>
      <Select
        fullWidth
        selectedKey={authType}
        onSelectionChange={(key) => {
          const next = authTypes.find((item) => item === String(key));
          if (!next) return;
          setAuthType(next);
          setResult(null);
        }}
        isDisabled={busy}
      >
        <Label>{t("install.authType")}</Label>
        <Select.Trigger>
          <Select.Value />
          <Select.Indicator />
        </Select.Trigger>
        <Select.Popover>
          <ListBox aria-label={t("install.authType")}>
            {authTypes.map((item) => (
              <ListBox.Item key={item} id={item} textValue={t("install.authOption", { type: item })}>
                {t("install.authOption", { type: item })}
                <ListBox.ItemIndicator />
              </ListBox.Item>
            ))}
          </ListBox>
        </Select.Popover>
      </Select>
      {authUsesName(authType) ? (
        <TextField
          fullWidth
          isRequired={!defaultName}
          value={authHeader}
          onChange={setAuthHeader}
          isInvalid={authHeader.trim() !== "" && !authNameValid(authType, authHeader)}
          isDisabled={busy}
        >
          <Label>{t("form.authName", { type: authType })}</Label>
          <Input autoComplete="off" spellCheck={false} placeholder={defaultName || t("form.authNamePlaceholder", { type: authType })} />
          {defaultName ? <Description>{t("install.nameDefault", { type: authType, name: defaultName })}</Description> : null}
        </TextField>
      ) : null}
      {usesSecret ? (
        <TextField fullWidth value={secret} onChange={setSecret} isDisabled={busy} isRequired={needsSecret}>
          <Label>{t("install.secret", { type: authType })}</Label>
          <Input type="password" autoComplete="off" placeholder={keepsSecret ? t("install.secretKeep") : ""} />
          <Description>{keepsSecret ? t("install.secretKeep") : t("install.secretHint")}</Description>
        </TextField>
      ) : null}
      {authType === "oauth" ? (
        <Card variant="secondary">
          <Card.Content className="space-y-3">
            <p className="text-sm text-foreground">
              {t("install.oauthState", { state: login ? login.status : savedOAuth ? "none" : "unsaved" })}
            </p>
            {login?.needsScope ? <p className="text-sm break-words text-warning">{t("oauth.needsScope", { scope: login.needsScope })}</p> : null}
            {savedOAuth ? (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" isPending={signing} isDisabled={saving || testing} onPress={redirectToSignIn}>
                  {({ isPending }) => (
                    <>
                      {isPending ? <Spinner color="current" size="sm" /> : <LogIn size={14} aria-hidden />}
                      {t("oauth.signIn", { again: login?.needsScope ? "more" : login ? "true" : "false" })}
                    </>
                  )}
                </Button>
                {login ? (
                  <Button size="sm" variant="ghost" isDisabled={busy} onPress={signOut}>
                    <LogOut size={14} aria-hidden />
                    {t("oauth.signOut")}
                  </Button>
                ) : null}
              </div>
            ) : (
              <p className="text-xs text-muted">{t("install.oauthHint", { saved: "false" })}</p>
            )}
          </Card.Content>
        </Card>
      ) : null}
      <TextField fullWidth value={baseUrl} onChange={setBaseUrl} isInvalid={!urlOk(baseUrl)} isDisabled={busy}>
        <Label>{t("install.baseUrl")}</Label>
        <Input autoComplete="off" placeholder="https://api.example.com/v1" />
        <Description>{t("install.baseHint")}</Description>
      </TextField>
      {canAssign ? (
        <Select
          fullWidth
          selectedKey={access}
          onSelectionChange={(key) => {
            const next = MCP_RULE_ACCESS.find((item) => item === String(key));
            if (next) setAccess(next);
          }}
          isDisabled={busy}
        >
          <Label>{t("server.companyDialog.access", { company: company.alias })}</Label>
          <Select.Trigger>
            <Select.Value />
            <Select.Indicator />
          </Select.Trigger>
          <Select.Popover>
            <ListBox aria-label={t("server.companyDialog.access", { company: company.alias })}>
              {MCP_RULE_ACCESS.map((item) => (
                <ListBox.Item key={item} id={item} textValue={t("server.companies.access", { access: item })}>
                  {t("server.companies.access", { access: item })}
                  <ListBox.ItemIndicator />
                </ListBox.Item>
              ))}
            </ListBox>
          </Select.Popover>
          <Description>{t("server.companyDialog.accessHint")}</Description>
        </Select>
      ) : null}
      {server.kind === "remote" && (authType !== "oauth" || login) ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="secondary" isPending={testing} isDisabled={saving || signing || !fieldsOk} onPress={test}>
            {({ isPending }) => (
              <>
                {isPending ? <Spinner color="current" size="sm" /> : <PlugZap size={14} aria-hidden />}
                {t("server.test")}
              </>
            )}
          </Button>
        </div>
      ) : null}
      {result ? <TestResult result={result} /> : null}
    </FormDialog>
  );
}
