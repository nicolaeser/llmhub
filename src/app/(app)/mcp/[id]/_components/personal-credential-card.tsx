"use client";

import { useState, useTransition } from "react";
import {
  Alert,
  Button,
  Card,
  Description,
  Form,
  Input,
  Label,
  ListBox,
  Select,
  Spinner,
  Switch,
  TextField,
  toast,
  useOverlayState,
} from "@heroui/react";
import { LogIn, LogOut, PlugZap, Save, Trash2 } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import ConfirmDialog from "@/components/console/confirm-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import { MCP_STATIC_AUTH_TYPES, authNameValid, authUsesName, installedAuthName } from "@/schemas/mcp";
import type { McpCredentialTestResult, McpServerView, McpStaticAuthType } from "@/types/mcp";
import {
  deletePersonalMcpCredentialAction,
  disconnectPersonalMcpOAuthAction,
  savePersonalMcpCredentialAction,
  startPersonalMcpOAuthAction,
  testMcpCredentialAction,
} from "../../_action";
import { PersonalStatusChip } from "../../_components/server-row";
import { browserSignIn, personalStateOf } from "../../_components/server-view";
import TestResult from "./test-result";

function staticAuthOf(value: string | undefined): McpStaticAuthType {
  return MCP_STATIC_AUTH_TYPES.find((type) => type === value) ?? "bearer";
}

export default function PersonalCredentialCard({
  server,
  canConnect,
  canRead,
  onChanged,
}: {
  server: McpServerView;
  canConnect: boolean;
  canRead: boolean;
  onChanged: (server: McpServerView) => void;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  const showError = useErrorToast();
  const existing = server.myCredential;
  const oauth = browserSignIn(server);
  const [enabled, setEnabled] = useState(existing?.enabled ?? true);
  const [authType, setAuthType] = useState<McpStaticAuthType>(
    staticAuthOf(existing && existing.authType !== "oauth" ? existing.authType : server.authType),
  );
  const [authHeader, setAuthHeader] = useState(existing?.authHeader ?? "");
  const [secret, setSecret] = useState("");
  const [result, setResult] = useState<McpCredentialTestResult | null>(null);
  const [saving, startSave] = useTransition();
  const [testing, startTest] = useTransition();
  const [removing, startRemove] = useTransition();
  const removeState = useOverlayState();
  const state = personalStateOf(server) ?? "required";
  const login = existing?.oauth ?? null;
  const keepsSecret = Boolean(existing?.hasSecret && existing.authType === authType);
  const needsSecret = enabled && authType !== "none" && !secret.trim() && !keepsSecret;
  const defaultName = installedAuthName(authType, "", server);
  const headerValid = authNameValid(authType, authHeader.trim() || defaultName);
  const busy = saving || testing || removing;
  const when = login?.connectedAt ? format.dateTime(new Date(login.connectedAt), { dateStyle: "medium", timeStyle: "short" }) : "";

  function signIn() {
    startSave(async () => {
      const started = await startPersonalMcpOAuthAction(server.id);
      if (isActionFail(started)) {
        showError(started.error);
        return;
      }
      window.location.assign(started.url);
    });
  }

  function signOut() {
    startRemove(async () => {
      const done = await disconnectPersonalMcpOAuthAction(server.id);
      if (isActionFail(done)) {
        showError(done.error);
        return;
      }
      onChanged(done.server);
      setResult(null);
      toast(t("oauth.signedOut"), { variant: "success" });
    });
  }

  function test() {
    startTest(async () => {
      const tested = await testMcpCredentialAction(
        oauth
          ? { kind: "personal", serverId: server.id }
          : { kind: "personal", serverId: server.id, draft: { authType, authHeader: authHeader.trim(), secret, baseUrl: "" } },
      );
      if (isActionFail(tested)) {
        showError(tested.error);
        return;
      }
      setResult(tested);
    });
  }

  function save() {
    startSave(async () => {
      const saved = await savePersonalMcpCredentialAction({
        serverId: server.id,
        enabled,
        authType,
        authHeader: authHeader.trim(),
        secret,
        clearSecret: false,
      });
      if (isActionFail(saved)) {
        showError(saved.error);
        return;
      }
      onChanged(saved.server);
      setSecret("");
      if (saved.test) setResult(saved.test);
      toast(t("personal.saved"), { variant: "success" });
    });
  }

  function remove() {
    startRemove(async () => {
      const done = await deletePersonalMcpCredentialAction(server.id);
      if (isActionFail(done)) {
        showError(done.error);
        return;
      }
      onChanged(done.server);
      setResult(null);
      setSecret("");
      toast(t("personal.removed"), { variant: "success" });
    });
  }

  return (
    <Card>
      <Card.Header className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Card.Title>{t("server.personal.title")}</Card.Title>
          <Card.Description>{t("server.personal.description", { auth: oauth ? "oauth" : "static" })}</Card.Description>
        </div>
        {canConnect ? <PersonalStatusChip state={state} /> : null}
      </Card.Header>
      <Card.Content className="space-y-4">
        {!canConnect ? (
          <p className="text-sm text-muted">{t("server.personal.noSelf")}</p>
        ) : oauth ? (
          when || login?.scope || state === "expired" || login?.needsScope ? (
            <div className="space-y-2">
              {when ? <p className="text-sm text-foreground">{t("personal.connectedAt", { when })}</p> : null}
              {login?.scope ? <p className="text-xs break-words text-muted">{t("personal.scope", { scope: login.scope })}</p> : null}
              {state === "expired" ? <p className="text-sm text-danger">{t("personal.expiredHint")}</p> : null}
              {login?.needsScope ? (
                <Alert status="warning">
                  <Alert.Indicator />
                  <Alert.Content>
                    <Alert.Description>{t("oauth.needsScope", { scope: login.needsScope })}</Alert.Description>
                  </Alert.Content>
                </Alert>
              ) : null}
            </div>
          ) : null
        ) : (
          <Form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy && headerValid && !needsSecret) save();
            }}
          >
            <Switch isSelected={enabled} onChange={setEnabled} isDisabled={busy}>
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
                <Label>{t("personal.enabled")}</Label>
              </Switch.Content>
              <Description>{t("personal.enabledHint")}</Description>
            </Switch>
            <div className="grid gap-4 sm:grid-cols-2">
              <Select
                fullWidth
                selectedKey={authType}
                onSelectionChange={(key) => {
                  const next = MCP_STATIC_AUTH_TYPES.find((item) => item === String(key));
                  if (!next) return;
                  setAuthType(next);
                  setResult(null);
                }}
                isDisabled={busy}
              >
                <Label>{t("form.authType")}</Label>
                <Select.Trigger>
                  <Select.Value />
                  <Select.Indicator />
                </Select.Trigger>
                <Select.Popover>
                  <ListBox aria-label={t("form.authType")}>
                    {MCP_STATIC_AUTH_TYPES.map((item) => (
                      <ListBox.Item key={item} id={item} textValue={t("form.authOption", { type: item })}>
                        {t("form.authOption", { type: item })}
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
                  {defaultName ? <Description>{t("personal.nameDefault", { name: defaultName })}</Description> : null}
                </TextField>
              ) : null}
            </div>
            {authType !== "none" ? (
              <TextField fullWidth value={secret} onChange={setSecret} isDisabled={busy} isRequired={needsSecret}>
                <Label>{t("install.secret", { type: authType })}</Label>
                <Input type="password" autoComplete="off" placeholder={keepsSecret ? t("personal.secretKeep") : ""} />
                <Description>{keepsSecret ? t("personal.secretKeep") : t("personal.secretHint")}</Description>
              </TextField>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" isPending={saving} isDisabled={testing || removing || !headerValid || needsSecret || !server.enabled}>
                {({ isPending }) => (
                  <>
                    {isPending ? <Spinner color="current" size="sm" /> : <Save size={16} aria-hidden />}
                    {tCommon("save")}
                  </>
                )}
              </Button>
              {server.kind === "remote" ? (
                <Button
                  variant="secondary"
                  isPending={testing}
                  isDisabled={saving || removing || !headerValid || !server.enabled}
                  onPress={test}
                >
                  {({ isPending }) => (
                    <>
                      {isPending ? <Spinner color="current" size="sm" /> : <PlugZap size={16} aria-hidden />}
                      {t("server.test")}
                    </>
                  )}
                </Button>
              ) : null}
              {existing ? (
                <Button variant="danger-soft" isPending={removing} isDisabled={saving || testing} onPress={removeState.open}>
                  {({ isPending }) => (
                    <>
                      {isPending ? <Spinner color="current" size="sm" /> : <Trash2 size={16} aria-hidden />}
                      {t("personal.remove")}
                    </>
                  )}
                </Button>
              ) : null}
            </div>
          </Form>
        )}
        {result ? <TestResult result={result} /> : null}
        <p className="text-xs text-muted">
          {t("server.personal.fallback", { fallback: server.credentialFallback })}
          {canRead ? ` ${t("personal.connections", { count: server.personalConnectionCount })}` : ""}
        </p>
      </Card.Content>
      {canConnect && oauth ? (
        <Card.Footer className="flex-wrap gap-2">
          <Button
            variant={state === "connected" ? "secondary" : "primary"}
            isPending={saving}
            isDisabled={removing || testing || !server.enabled}
            onPress={signIn}
          >
            {({ isPending }) => (
              <>
                {isPending ? <Spinner color="current" size="sm" /> : <LogIn size={16} aria-hidden />}
                {t("oauth.signIn", { again: login?.needsScope ? "more" : login ? "true" : "false" })}
              </>
            )}
          </Button>
          {login ? (
            <Button variant="secondary" isPending={testing} isDisabled={saving || removing} onPress={test}>
              {({ isPending }) => (
                <>
                  {isPending ? <Spinner color="current" size="sm" /> : <PlugZap size={16} aria-hidden />}
                  {t("server.test")}
                </>
              )}
            </Button>
          ) : null}
          {login ? (
            <Button variant="ghost" isPending={removing} isDisabled={saving || testing} onPress={signOut}>
              {({ isPending }) => (
                <>
                  {isPending ? <Spinner color="current" size="sm" /> : <LogOut size={16} aria-hidden />}
                  {t("oauth.signOut")}
                </>
              )}
            </Button>
          ) : null}
        </Card.Footer>
      ) : null}
      <ConfirmDialog
        state={removeState}
        title={t("server.personal.removeTitle")}
        description={t("personal.removeHint")}
        confirmLabel={t("personal.remove")}
        cancelLabel={tCommon("cancel")}
        pending={removing}
        onConfirm={remove}
      />
    </Card>
  );
}
