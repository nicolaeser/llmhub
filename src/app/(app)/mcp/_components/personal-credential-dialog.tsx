"use client";

import { useState, useTransition } from "react";
import {
  Alert,
  Button,
  Card,
  Chip,
  Description,
  Input,
  Label,
  ListBox,
  Modal,
  Select,
  Spinner,
  Switch,
  TextField,
  toast,
  type useOverlayState,
} from "@heroui/react";
import { KeyRound, LogIn, LogOut, Trash2 } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import FormDialog, { FORM_DIALOG_WIDTHS } from "@/components/console/form-dialog";
import IconTile from "@/components/console/icon-tile";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import { MCP_STATIC_AUTH_TYPES, authNameValid, authUsesName, installedAuthName } from "@/schemas/mcp";
import type { McpServerView, McpStaticAuthType } from "@/types/mcp";
import {
  deletePersonalMcpCredentialAction,
  disconnectPersonalMcpOAuthAction,
  savePersonalMcpCredentialAction,
  startPersonalMcpOAuthAction,
} from "../_action";
import { personalStateOf, type PersonalState } from "./server-view";

const STATE_COLOR = {
  connected: "success",
  more_access: "warning",
  expired: "danger",
  required: "warning",
} as const satisfies Record<PersonalState, "success" | "warning" | "danger">;

function staticAuthOf(value: string | undefined): McpStaticAuthType {
  return MCP_STATIC_AUTH_TYPES.find((type) => type === value) ?? "bearer";
}

function usesPersonalOAuth(server: McpServerView | null): boolean {
  return Boolean(
    server && server.kind === "remote" && server.authType === "oauth" && server.oauthGrant === "authorization_code",
  );
}

export default function PersonalCredentialDialog({
  state,
  server,
  onSaved,
}: {
  state: ReturnType<typeof useOverlayState>;
  server: McpServerView | null;
  onSaved: (server: McpServerView) => void;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  const showError = useErrorToast();
  const existing = server?.myCredential ?? null;
  const oauth = usesPersonalOAuth(server);
  const [enabled, setEnabled] = useState(existing?.enabled ?? true);
  const [authType, setAuthType] = useState<McpStaticAuthType>(
    staticAuthOf(existing && existing.authType !== "oauth" ? existing.authType : server?.authType),
  );
  const [authHeader, setAuthHeader] = useState(existing?.authHeader ?? "");
  const [secret, setSecret] = useState("");
  const [pending, start] = useTransition();
  const [removing, startRemove] = useTransition();

  if (!server) return null;

  const personalState = personalStateOf(server) ?? "required";

  if (oauth) {
    const login = existing?.oauth ?? null;
    const busy = pending || removing;

    function signIn() {
      if (!server) return;
      start(async () => {
        const result = await startPersonalMcpOAuthAction(server.id);
        if (isActionFail(result)) {
          showError(result.error);
          return;
        }
        window.location.assign(result.url);
      });
    }

    function signOut(close: () => void) {
      if (!server) return;
      startRemove(async () => {
        const result = await disconnectPersonalMcpOAuthAction(server.id);
        if (isActionFail(result)) {
          showError(result.error);
          return;
        }
        onSaved(result.server);
        toast(t("oauth.signedOut"), { variant: "success" });
        close();
      });
    }

    return (
      <Modal.Backdrop variant="blur" isOpen={state.isOpen} onOpenChange={state.setOpen}>
        <Modal.Container>
          <Modal.Dialog className={FORM_DIALOG_WIDTHS.md}>
            {({ close }) => (
              <>
                <Modal.Header className="flex-row items-start gap-3">
                  <IconTile icon={LogIn} />
                  <div className="min-w-0 flex-1">
                    <Modal.Heading>{t("personal.title", { name: server.name })}</Modal.Heading>
                    <p className="text-sm text-muted">{t("personal.oauthDescription")}</p>
                  </div>
                </Modal.Header>
                <Modal.Body className="flex flex-col gap-4">
                  <Card variant="secondary">
                    <Card.Content className="space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm font-medium text-foreground">{t("personal.statusLabel")}</span>
                        <Chip size="sm" variant="soft" color={STATE_COLOR[personalState]}>
                          {t("personal.state", { state: personalState })}
                        </Chip>
                      </div>
                      {login?.connectedAt ? (
                        <p className="text-xs text-muted">
                          {t("personal.connectedAt", {
                            when: format.dateTime(new Date(login.connectedAt), { dateStyle: "medium", timeStyle: "short" }),
                          })}
                        </p>
                      ) : null}
                      {login?.scope ? (
                        <p className="text-xs break-words text-muted">{t("personal.scope", { scope: login.scope })}</p>
                      ) : null}
                    </Card.Content>
                  </Card>
                  {login?.needsScope ? (
                    <Alert status="warning">
                      <Alert.Indicator />
                      <Alert.Content>
                        <Alert.Description>{t("oauth.needsScope", { scope: login.needsScope })}</Alert.Description>
                      </Alert.Content>
                    </Alert>
                  ) : null}
                </Modal.Body>
                <Modal.Footer>
                  <Button variant="tertiary" onPress={close} isDisabled={busy}>
                    {tCommon("close")}
                  </Button>
                  {login ? (
                    <Button variant="danger-soft" isPending={removing} isDisabled={pending} onPress={() => signOut(close)}>
                      {({ isPending }) => (
                        <>
                          {isPending ? <Spinner color="current" size="sm" /> : <LogOut size={14} aria-hidden />}
                          {t("oauth.signOut")}
                        </>
                      )}
                    </Button>
                  ) : null}
                  <Button isPending={pending} isDisabled={removing || !server.enabled} onPress={signIn}>
                    {({ isPending }) => (
                      <>
                        {isPending ? <Spinner color="current" size="sm" /> : <LogIn size={14} aria-hidden />}
                        {t("oauth.signIn", { again: login?.needsScope ? "more" : login ? "true" : "false" })}
                      </>
                    )}
                  </Button>
                </Modal.Footer>
              </>
            )}
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    );
  }

  const keepsSecret = Boolean(existing?.hasSecret && existing.authType === authType);
  const needsSecret = enabled && authType !== "none" && !secret.trim() && !keepsSecret;
  const defaultName = installedAuthName(authType, "", server);
  const headerValid = authNameValid(authType, authHeader.trim() || defaultName);
  const busy = pending || removing;

  function save(close: () => void) {
    if (!server) return;
    start(async () => {
      const result = await savePersonalMcpCredentialAction({
        serverId: server.id,
        enabled,
        authType,
        authHeader: authHeader.trim(),
        secret,
        clearSecret: false,
      });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onSaved(result.server);
      toast(t("personal.saved"), { variant: "success" });
      close();
    });
  }

  function remove() {
    if (!server) return;
    startRemove(async () => {
      const result = await deletePersonalMcpCredentialAction(server.id);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onSaved(result.server);
      toast(t("personal.removed"), { variant: "success" });
      state.close();
    });
  }

  return (
    <FormDialog
      state={state}
      size="md"
      icon={KeyRound}
      title={t("personal.title", { name: server.name })}
      description={t("personal.staticDescription")}
      submitLabel={tCommon("save")}
      pending={pending}
      isSubmitDisabled={removing || !headerValid || needsSecret || !server.enabled}
      onSubmit={save}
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
      <Select
        fullWidth
        selectedKey={authType}
        onSelectionChange={(key) => {
          const next = MCP_STATIC_AUTH_TYPES.find((item) => item === String(key));
          if (next) setAuthType(next);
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
          <Input
            autoComplete="off"
            spellCheck={false}
            placeholder={defaultName || t("form.authNamePlaceholder", { type: authType })}
          />
          {defaultName ? <Description>{t("personal.nameDefault", { name: defaultName })}</Description> : null}
        </TextField>
      ) : null}
      {authType !== "none" ? (
        <TextField fullWidth value={secret} onChange={setSecret} isDisabled={busy} isRequired={needsSecret}>
          <Label>{t("install.secret", { type: authType })}</Label>
          <Input type="password" autoComplete="off" placeholder={keepsSecret ? t("personal.secretKeep") : ""} />
          <Description>{keepsSecret ? t("personal.secretKeep") : t("personal.secretHint")}</Description>
        </TextField>
      ) : null}
      {existing ? (
        <Card variant="secondary">
          <Card.Content className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-muted">{t("personal.removeHint")}</p>
            <Button size="sm" variant="danger-soft" isPending={removing} isDisabled={pending} onPress={remove}>
              {({ isPending }) => (
                <>
                  {isPending ? <Spinner color="current" size="sm" /> : <Trash2 size={14} aria-hidden />}
                  {t("personal.remove")}
                </>
              )}
            </Button>
          </Card.Content>
        </Card>
      ) : null}
    </FormDialog>
  );
}
