"use client";

import { Fragment, useState, useTransition } from "react";
import {
  Alert,
  Button,
  Card,
  Chip,
  Description,
  Input,
  Label,
  Separator,
  Spinner,
  Switch,
  TextField,
  toast,
  type useOverlayState,
} from "@heroui/react";
import { PlugZap } from "lucide-react";
import { useTranslations } from "next-intl";
import StepDialog from "@/components/console/step-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import { authNameValid, urlToken } from "@/schemas/mcp";
import type {
  McpAuthType,
  McpCredentialFallback,
  McpCredentialMode,
  McpOAuthGrant,
  McpProbeResult,
  McpServerView,
  McpToolSpec,
} from "@/types/mcp";
import { createMcpServerAction, probeMcpServerAction } from "../_action";
import ServerAuthFields, { type ServerAuth } from "./server-auth-fields";

export function secretNeeded(
  authType: McpAuthType,
  grant: McpOAuthGrant,
  mode: McpCredentialMode,
  fallback: McpCredentialFallback,
): boolean {
  if (authType === "oauth") return grant === "client_credentials";
  if (authType === "none") return false;
  return mode === "shared" || (mode === "person" && fallback === "shared");
}

export default function ServerDialog({
  state,
  redirectUri,
  onSaved,
}: {
  state: ReturnType<typeof useOverlayState>;
  redirectUri: string;
  onSaved: (server: McpServerView) => void;
}) {
  const t = useTranslations("Mcp");
  const showError = useErrorToast();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [url, setUrl] = useState("");
  const [internal, setInternal] = useState(false);
  const [auth, setAuth] = useState<ServerAuth>({
    authType: "none",
    authHeader: "",
    secret: "",
    oauthGrant: "authorization_code",
    oauthClientId: "",
    oauthScopes: "",
    credentialMode: "shared",
    credentialFallback: "none",
  });
  const [enabled, setEnabled] = useState(true);
  const [tools, setTools] = useState<McpToolSpec[]>([]);
  const [disabled, setDisabled] = useState<string[]>([]);
  const [probe, setProbe] = useState<McpProbeResult | null>(null);
  const [testing, startTest] = useTransition();
  const [saving, startSave] = useTransition();
  const { authType, authHeader, secret, oauthGrant, oauthClientId, oauthScopes, credentialMode, credentialFallback } = auth;
  const oauth = authType === "oauth";
  const secretRequired = secretNeeded(authType, oauthGrant, credentialMode, credentialFallback);
  const needsSecret = secretRequired && !secret.trim();
  const basicPerCaller =
    authType === "basic" && (credentialMode === "company" || (credentialMode === "person" && credentialFallback !== "shared"));
  const headerValid = (basicPerCaller && authHeader.trim() === "") || authNameValid(authType, authHeader);
  const clientValid = !oauth || oauthGrant !== "client_credentials" || (credentialMode !== "person" && oauthClientId.trim() !== "");
  const serverReady = name.trim() !== "" && url.trim() !== "";
  const tokenInUrl = urlToken(url);

  function moveToken() {
    if (!tokenInUrl) return;
    setUrl(tokenInUrl.url);
    setAuth((current) => ({ ...current, authType: "query", authHeader: tokenInUrl.name, secret: tokenInUrl.value }));
  }
  const authReady = headerValid && clientValid && !needsSecret;
  const signInPending = probe?.error === "MCP_AUTH_REQUIRED" && oauth && oauthGrant === "authorization_code";
  const pending = saving || testing;
  const enabledCount = tools.filter((tool) => !disabled.includes(tool.name)).length;

  function test() {
    startTest(async () => {
      const result = await probeMcpServerAction({
        url: url.trim(),
        authType,
        authHeader: authHeader.trim(),
        secret,
        internal,
        oauthGrant,
        oauthClientId: oauthClientId.trim(),
        oauthScopes: oauthScopes.trim(),
      });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      setProbe(result);
      if (result.connected) setTools(result.tools);
    });
  }

  function toggleTool(tool: string, on: boolean) {
    setDisabled((current) => (on ? current.filter((item) => item !== tool) : [...new Set([...current, tool])]));
  }

  function save(close: () => void) {
    startSave(async () => {
      const off = new Set(disabled);
      const restricted = tools.some((tool) => off.has(tool.name));
      const body = {
        name: name.trim(),
        description: description.trim(),
        url: url.trim(),
        authType,
        authHeader: authHeader.trim(),
        secret,
        clearSecret: false,
        oauthGrant,
        oauthClientId: oauthClientId.trim(),
        oauthScopes: oauthScopes.trim(),
        internal,
        enabled,
        credentialMode,
        credentialFallback: credentialMode === "person" ? credentialFallback : "none",
        toolsRestricted: restricted,
        allowedTools: restricted ? tools.filter((tool) => !off.has(tool.name)).map((tool) => tool.name) : [],
      };
      const result = await createMcpServerAction(body);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onSaved(result.server);
      toast(t("form.saved", { mode: "create" }), { variant: "success" });
      if (result.server.status === "signin") toast(t("form.signInNext"));
      else if (result.server.lastError) toast.danger(t("errors.code", { code: result.server.lastError }));
      close();
    });
  }

  const serverStep = (
    <>
      <TextField fullWidth isRequired value={name} onChange={setName} isDisabled={pending}>
        <Label>{t("form.name")}</Label>
        <Input placeholder={t("form.namePlaceholder")} />
        <Description>{t("form.nameHint")}</Description>
      </TextField>
      <TextField fullWidth isRequired value={url} onChange={setUrl} isDisabled={pending}>
        <Label>{t("form.url")}</Label>
        <Input inputMode="url" placeholder="https://mcp.example.com/mcp" />
        <Description>{t("form.urlHint")}</Description>
      </TextField>
      {tokenInUrl ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t("form.urlTokenTitle", { name: tokenInUrl.name })}</Alert.Title>
            <Alert.Description>{t("form.urlToken")}</Alert.Description>
          </Alert.Content>
          <Button size="sm" variant="secondary" isDisabled={pending} onPress={moveToken}>
            {t("form.urlTokenMove")}
          </Button>
        </Alert>
      ) : null}
      <TextField fullWidth value={description} onChange={setDescription} isDisabled={pending}>
        <Label>{t("form.descriptionField")}</Label>
        <Input />
        <Description>{t("form.descriptionHint")}</Description>
      </TextField>
      <Switch isSelected={internal} onChange={setInternal} isDisabled={pending}>
        <Switch.Content>
          <Switch.Control>
            <Switch.Thumb />
          </Switch.Control>
          <Label>{t("form.internal")}</Label>
        </Switch.Content>
        <Description>{t("form.internalHint")}</Description>
      </Switch>
    </>
  );

  const toolsStep = (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm font-medium text-foreground">{t("form.tools")}</p>
          {tools.length ? (
            <Chip size="sm" variant="soft">
              {t("allowedCount", { allowed: enabledCount, count: tools.length })}
            </Chip>
          ) : null}
        </div>
        <Button
          variant="secondary"
          size="sm"
          isPending={testing}
          isDisabled={!url.trim() || !headerValid || !clientValid || saving}
          onPress={test}
        >
          {({ isPending }) => (
            <>
              {isPending ? <Spinner color="current" size="sm" /> : <PlugZap size={14} aria-hidden />}
              {t("form.test")}
            </>
          )}
        </Button>
      </div>
      {probe && signInPending ? (
        <Alert status="accent">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t("form.oauthReady")}</Alert.Title>
            <Alert.Description>{t("form.oauthReadyHint")}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : probe ? (
        <Alert status={probe.connected ? "success" : "danger"}>
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>
              {probe.connected
                ? t("form.testOk", { named: String(Boolean(probe.serverName)), name: probe.serverName, count: probe.tools.length })
                : t("form.testFailed")}
            </Alert.Title>
            <Alert.Description>
              {probe.connected
                ? t("protocol", { era: probe.era ?? "unknown", version: probe.protocolVersion })
                : t("errors.code", { code: probe.error })}
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {tools.length ? (
        <Card variant="secondary" className="max-h-80 overflow-y-auto">
          <Card.Content className="gap-0">
            {tools.map((tool, index) => (
              <Fragment key={tool.name}>
                {index > 0 ? <Separator /> : null}
                <div className="flex items-start justify-between gap-3 py-2.5">
                  <div className="min-w-0">
                    <p className="font-mono text-sm break-all text-foreground">{tool.name}</p>
                    {tool.description ? <p className="text-xs break-words text-muted">{tool.description}</p> : null}
                  </div>
                  <Switch
                    size="sm"
                    isSelected={!disabled.includes(tool.name)}
                    onChange={(on) => toggleTool(tool.name, on)}
                    isDisabled={pending}
                    aria-label={t("form.toggleTool", { name: tool.name })}
                  >
                    <Switch.Content>
                      <Switch.Control>
                        <Switch.Thumb />
                      </Switch.Control>
                    </Switch.Content>
                  </Switch>
                </div>
              </Fragment>
            ))}
          </Card.Content>
        </Card>
      ) : (
        <p className="text-sm text-muted">{t("form.noTools")}</p>
      )}
      <Separator />
      <Switch isSelected={enabled} onChange={setEnabled} isDisabled={pending}>
        <Switch.Content>
          <Switch.Control>
            <Switch.Thumb />
          </Switch.Control>
          <Label>{t("form.enabled")}</Label>
        </Switch.Content>
        <Description>{t("form.enabledHint")}</Description>
      </Switch>
    </>
  );

  return (
    <StepDialog
      state={state}
      size="lg"
      title={t("form.title", { mode: "create", name: "" })}
      description={t("form.description")}
      submitLabel={t("form.submit", { mode: "create" })}
      pending={saving}
      isSubmitDisabled={testing}
      onSubmit={save}
      steps={[
        {
          id: "server",
          title: t("form.step", { step: "server" }),
          description: t("form.stepHint", { step: "server" }),
          isValid: serverReady,
          content: serverStep,
        },
        {
          id: "signin",
          title: t("form.step", { step: "signin" }),
          description: t("form.stepHint", { step: "signin" }),
          isValid: authReady,
          content: (
            <ServerAuthFields
              value={auth}
              onChange={(patch) => setAuth((current) => ({ ...current, ...patch }))}
              hosted={false}
              keepsSecret={false}
              secretRequired={secretRequired}
              headerValid={headerValid}
              redirectUri={redirectUri}
              isDisabled={pending}
            />
          ),
        },
        {
          id: "tools",
          title: t("form.step", { step: "tools" }),
          description: t("form.stepHint", { step: "tools" }),
          optional: true,
          content: toolsStep,
        },
      ]}
    />
  );
}
