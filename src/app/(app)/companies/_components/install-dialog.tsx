"use client";

import { useState, useTransition } from "react";
import {
  Alert,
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
import { LogIn, LogOut } from "lucide-react";
import { useTranslations } from "next-intl";
import FormDialog from "@/components/console/form-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import { MCP_AUTH_TYPES, MCP_STATIC_AUTH_TYPES, authNameValid, authUsesName, installedAuthName } from "@/schemas/mcp";
import type { ActionFail } from "@/types/actions";
import type { McpAuthType, McpInstallationView, McpServerView } from "@/types/mcp";

type ServerResult = Promise<{ server: McpServerView } | ActionFail>;
type InstallationTarget = { serverId: string; orgId: string };

function installAuth(value: string | undefined, oauth: boolean): McpAuthType {
  if (value === "oauth") return oauth ? "oauth" : "bearer";
  return MCP_STATIC_AUTH_TYPES.find((type) => type === value) ?? "bearer";
}

function oauthOffered(server: McpServerView | null): boolean {
  return Boolean(server && server.kind === "remote" && server.authType === "oauth" && server.oauthGrant === "authorization_code");
}

function urlOk(baseUrl: string): boolean {
  return baseUrl.trim() === "" || /^https?:\/\//.test(baseUrl.trim());
}

export default function InstallDialog({
  state,
  server,
  companies,
  companyId,
  canManage,
  onInstall,
  onTemplate,
  onSaved,
  onSignIn,
  onSignOut,
}: {
  state: ReturnType<typeof useOverlayState>;
  server: McpServerView | null;
  companies: { id: string; alias: string }[];
  companyId: string | null;
  canManage: boolean;
  onInstall: (input: {
    serverId: string;
    orgId: string;
    enabled: boolean;
    baseUrl: string;
    authType: McpAuthType;
    authHeader: string;
    secret: string;
  }) => ServerResult;
  onTemplate?: (input: { id: string; template: boolean }) => ServerResult;
  onSaved: (server: McpServerView) => void;
  onSignIn?: (input: InstallationTarget) => Promise<{ url: string } | ActionFail>;
  onSignOut?: (input: InstallationTarget) => ServerResult;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const showError = useErrorToast();
  const initialOrg = companyId || server?.installations[0]?.orgId || companies[0]?.id || "";
  const initial = server?.installations.find((row) => row.orgId === initialOrg) ?? null;
  const [orgId, setOrgId] = useState(initialOrg);
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? "");
  const oauth = oauthOffered(server);
  const authTypes = oauth ? MCP_AUTH_TYPES : MCP_STATIC_AUTH_TYPES;
  const [authType, setAuthType] = useState<McpAuthType>(installAuth(initial?.authType ?? server?.authType, oauth));
  const [authHeader, setAuthHeader] = useState(initial?.authHeader ?? "");
  const [secret, setSecret] = useState("");
  const [shared, setShared] = useState(server?.template ?? false);
  const [pending, start] = useTransition();
  const current = server?.installations.find((row) => row.orgId === orgId) ?? null;
  const keepsSecret = Boolean(current?.hasSecret && current.authType === authType);
  const usesSecret = authType !== "none" && authType !== "oauth";
  const needsSecret = enabled && usesSecret && !secret.trim() && !keepsSecret;
  const [signing, startSigning] = useTransition();
  const savedOAuth = current?.authType === "oauth";
  const login = savedOAuth ? current?.oauth ?? null : null;
  const togglesTemplate = Boolean(canManage && onTemplate);
  const connect = (togglesTemplate ? shared : Boolean(server?.template)) && Boolean(orgId);
  const defaultName = server ? installedAuthName(authType, "", server) : "";
  const fieldsOk = authNameValid(authType, authHeader.trim() || defaultName) && urlOk(baseUrl) && !needsSecret;
  const templateChanged = Boolean(togglesTemplate && server && shared !== server.template);

  function apply(row: McpInstallationView | null, fallback: string) {
    setEnabled(row?.enabled ?? true);
    setBaseUrl(row?.baseUrl ?? "");
    setAuthType(installAuth(row?.authType ?? fallback, oauth));
    setAuthHeader(row?.authHeader ?? "");
    setSecret("");
  }

  function chooseOrg(next: string) {
    setOrgId(next);
    apply(server?.installations.find((row) => row.orgId === next) ?? null, server?.authType ?? "bearer");
  }

  function signIn() {
    if (!server || !onSignIn) return;
    startSigning(async () => {
      const result = await onSignIn({ serverId: server.id, orgId });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      window.location.assign(result.url);
    });
  }

  function signOut() {
    if (!server || !onSignOut) return;
    startSigning(async () => {
      const result = await onSignOut({ serverId: server.id, orgId });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onSaved(result.server);
      toast(t("oauth.signedOut"), { variant: "success" });
    });
  }

  function save(close: () => void) {
    if (!server) return;
    start(async () => {
      let latest = server;
      if (onTemplate && togglesTemplate && shared && !server.template) {
        const flipped = await onTemplate({ id: server.id, template: true });
        if (isActionFail(flipped)) {
          showError(flipped.error);
          return;
        }
        latest = flipped.server;
      }
      if (connect) {
        const saved = await onInstall({
          serverId: server.id,
          orgId,
          enabled,
          baseUrl: baseUrl.trim(),
          authType,
          authHeader: authHeader.trim(),
          secret,
        });
        if (isActionFail(saved)) {
          showError(saved.error);
          return;
        }
        latest = saved.server;
        const signedInNow = latest.installations.find((row) => row.orgId === orgId)?.oauth?.status === "active";
        if (authType === "oauth" && enabled && onSignIn && !signedInNow) {
          const started = await onSignIn({ serverId: server.id, orgId });
          if (!isActionFail(started)) {
            window.location.assign(started.url);
            return;
          }
          showError(started.error);
        }
      }
      if (onTemplate && togglesTemplate && !shared && server.template) {
        const flipped = await onTemplate({ id: server.id, template: false });
        if (isActionFail(flipped)) {
          showError(flipped.error);
          return;
        }
        latest = flipped.server;
      }
      onSaved(latest);
      toast(t("install.saved"), { variant: "success" });
      close();
    });
  }

  return (
    <FormDialog
      state={state}
      size="lg"
      title={t("install.title", { name: server?.name ?? "" })}
      description={t("install.description")}
      submitLabel={tCommon("save")}
      pending={pending}
      isSubmitDisabled={!server || (connect && !fieldsOk) || (!connect && !templateChanged)}
      onSubmit={save}
    >
      {togglesTemplate ? (
        <Switch isSelected={shared} onChange={setShared} isDisabled={pending}>
          <Switch.Content>
            <Switch.Control>
              <Switch.Thumb />
            </Switch.Control>
            <Label>{t("install.template")}</Label>
          </Switch.Content>
          <Description>{t("install.templateHint")}</Description>
        </Switch>
      ) : null}
      {companies.length ? (
        <Select
          fullWidth
          selectedKey={companies.some((company) => company.id === orgId) ? orgId : undefined}
          onSelectionChange={(key) => chooseOrg(String(key))}
          isDisabled={pending || Boolean(companyId) || companies.length === 1}
        >
          <Label>{t("install.company")}</Label>
          <Select.Trigger>
            <Select.Value />
            <Select.Indicator />
          </Select.Trigger>
          <Select.Popover>
            <ListBox aria-label={t("install.company")}>
              {companies.map((company) => (
                <ListBox.Item key={company.id} id={company.id} textValue={company.alias}>
                  {company.alias}
                  <ListBox.ItemIndicator />
                </ListBox.Item>
              ))}
            </ListBox>
          </Select.Popover>
        </Select>
      ) : (
        <p className="text-sm text-muted">{t("install.companyEmpty")}</p>
      )}
      <Switch isSelected={enabled} onChange={setEnabled} isDisabled={pending || !orgId}>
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
          if (next) setAuthType(next);
        }}
        isDisabled={pending || !orgId}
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
          isDisabled={pending}
        >
          <Label>{t("form.authName", { type: authType })}</Label>
          <Input
            autoComplete="off"
            spellCheck={false}
            placeholder={defaultName || t("form.authNamePlaceholder", { type: authType })}
          />
          {defaultName ? <Description>{t("install.nameDefault", { type: authType, name: defaultName })}</Description> : null}
        </TextField>
      ) : null}
      {authType === "oauth" ? (
        <Card variant="secondary" className="gap-3">
          <p className="text-sm text-foreground">
            {t("install.oauthState", { state: login ? login.status : savedOAuth ? "none" : "unsaved" })}
          </p>
          {login?.needsScope ? (
            <Alert status="warning">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Description>{t("oauth.needsScope", { scope: login.needsScope })}</Alert.Description>
              </Alert.Content>
            </Alert>
          ) : null}
          {savedOAuth && onSignIn ? (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" isPending={signing} isDisabled={pending} onPress={signIn}>
                {({ isPending }) => (
                  <>
                    {isPending ? <Spinner color="current" size="sm" /> : <LogIn size={14} aria-hidden />}
                    {t("oauth.signIn", { again: login?.needsScope ? "more" : login ? "true" : "false" })}
                  </>
                )}
              </Button>
              {login && onSignOut ? (
                <Button size="sm" variant="ghost" isDisabled={pending || signing} onPress={signOut}>
                  <LogOut size={14} aria-hidden />
                  {t("oauth.signOut")}
                </Button>
              ) : null}
            </div>
          ) : (
            <p className="text-xs text-muted">{t("install.oauthHint", { saved: String(savedOAuth) })}</p>
          )}
        </Card>
      ) : null}
      {usesSecret ? (
        <TextField fullWidth value={secret} onChange={setSecret} isDisabled={pending || !orgId} isRequired={needsSecret}>
          <Label>{t("install.secret", { type: authType })}</Label>
          <Input type="password" autoComplete="off" placeholder={keepsSecret ? t("install.secretKeep") : ""} />
          <Description>{keepsSecret ? t("install.secretKeep") : t("install.secretHint")}</Description>
        </TextField>
      ) : null}
      <TextField fullWidth value={baseUrl} onChange={setBaseUrl} isInvalid={!urlOk(baseUrl)} isDisabled={pending || !orgId}>
        <Label>{t("install.baseUrl")}</Label>
        <Input autoComplete="off" placeholder="https://api.example.com/v1" />
        <Description>{t("install.baseHint")}</Description>
      </TextField>
    </FormDialog>
  );
}
