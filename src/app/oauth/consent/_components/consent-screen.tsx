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
  Select,
  Separator,
  Spinner,
  Switch,
  TextField,
} from "@heroui/react";
import { BadgeCheck, KeyRound, Laptop, Plug, ShieldAlert } from "lucide-react";
import { useTranslations } from "next-intl";
import IconTile from "@/components/console/icon-tile";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import type { ConsentView } from "@/types/oauth";
import { approveConsentAction, denyConsentAction } from "../_action";
import ConsentShell from "./consent-shell";

const NEW_KEY = "__new__";

function ConsentProblem({ error }: { error: string }) {
  const t = useTranslations("OAuthApps.consent");
  return (
    <ConsentShell>
      <div className="space-y-2 text-center">
        <h1 className="text-2xl font-semibold tracking-tight text-balance">{t("problemTitle")}</h1>
      </div>
      <Alert status="danger">
        <Alert.Indicator />
        <Alert.Content>
          <Alert.Description>{t("problem", { code: error })}</Alert.Description>
        </Alert.Content>
      </Alert>
    </ConsentShell>
  );
}

export default function ConsentScreen({ view, error }: { view: ConsentView | null; error: string | null }) {
  if (!view) return <ConsentProblem error={error ?? "OAUTH_REQUEST_INVALID"} />;
  return <ConsentForm view={view} />;
}

function ConsentForm({ view }: { view: ConsentView }) {
  const t = useTranslations("OAuthApps.consent");
  const tScopes = useTranslations("OAuthApps");
  const showError = useErrorToast();
  const firstKey = view.keys[0]?.id ?? (view.canCreateKey ? NEW_KEY : "");
  const [keyId, setKeyId] = useState(firstKey);
  const [alias, setAlias] = useState(view.client.name.slice(0, 80));
  const writes = view.scopes.includes("mcp:write");
  const [readOnly, setReadOnly] = useState(false);
  const [pending, start] = useTransition();
  const [leaving, setLeaving] = useState(false);
  const name = view.client.name || view.client.host || t("unnamed");
  const canApprove = keyId !== "" && (keyId !== NEW_KEY || alias.trim() !== "");
  const busy = pending || leaving;

  function finish(result: Awaited<ReturnType<typeof approveConsentAction>>) {
    if (isActionFail(result)) {
      showError(result.error);
      return;
    }
    setLeaving(true);
    window.location.assign(result.redirect);
  }

  function approve() {
    start(async () => {
      finish(
        await approveConsentAction({
          request: view.request,
          keyId: keyId === NEW_KEY ? "" : keyId,
          newKeyAlias: keyId === NEW_KEY ? alias.trim() : "",
          readOnly: writes && readOnly,
        }),
      );
    });
  }

  function deny() {
    start(async () => {
      finish(await denyConsentAction({ request: view.request }));
    });
  }

  return (
    <ConsentShell>
      <div className="space-y-2 text-center">
        <h1 className="text-2xl font-semibold tracking-tight text-balance break-words">{t("title", { name })}</h1>
        <p className="text-sm text-muted">{t("subtitle")}</p>
      </div>
      <Card className="gap-5 p-6 shadow-overlay sm:p-7">
        <Card variant="secondary" className="flex-row items-start gap-3">
          <IconTile icon={view.client.kind === "metadata" ? BadgeCheck : Plug} tone={view.client.kind === "metadata" ? "success" : "accent"} size="lg" />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-sm font-medium break-words text-foreground">{name}</p>
            <p className="text-xs break-words text-muted">
              {view.client.loopback
                ? t("loopbackHost")
                : t("host", { kind: view.client.kind, host: view.client.host || view.client.redirectHost })}
            </p>
            <div className="flex flex-wrap gap-2 pt-1">
              <Chip size="sm" variant="soft" color={view.client.kind === "metadata" ? "success" : "warning"}>
                {t("verification", { kind: view.client.kind })}
              </Chip>
            </div>
          </div>
        </Card>

        {view.client.kind === "dynamic" ? (
          <Alert status="warning">
            <Alert.Indicator>
              <ShieldAlert size={16} aria-hidden />
            </Alert.Indicator>
            <Alert.Content>
              <Alert.Description>{t("dynamicNotice", { host: view.client.redirectHost })}</Alert.Description>
            </Alert.Content>
          </Alert>
        ) : null}
        {view.client.loopback ? (
          <Alert status="accent">
            <Alert.Indicator>
              <Laptop size={16} aria-hidden />
            </Alert.Indicator>
            <Alert.Content>
              <Alert.Description>{t("loopbackNotice")}</Alert.Description>
            </Alert.Content>
          </Alert>
        ) : null}

        <div className="space-y-2">
          <p className="text-sm font-medium text-foreground">{t("accessTitle")}</p>
          <p className="text-sm text-muted">{tScopes("resource", { resource: view.resource })}</p>
          <p className="text-xs break-all text-muted">{view.resourceUrl}</p>
          <div className="flex flex-wrap gap-2">
            {view.scopes.map((scope) => (
              <Chip key={scope} size="sm" variant="soft">
                {tScopes("scope", { scope: scope === "mcp:write" ? "write" : "read" })}
              </Chip>
            ))}
          </div>
          {writes ? (
            <Switch isSelected={readOnly} onChange={setReadOnly} isDisabled={busy}>
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
                <Label>{t("readOnly")}</Label>
              </Switch.Content>
              <Description>{t("readOnlyHint")}</Description>
            </Switch>
          ) : null}
        </div>

        <Separator />

        {firstKey ? (
          <div className="space-y-4">
            <Select fullWidth selectedKey={keyId} onSelectionChange={(key) => setKeyId(String(key))} isDisabled={busy}>
              <Label>{t("keyLabel")}</Label>
              <Select.Trigger>
                <Select.Value />
                <Select.Indicator />
              </Select.Trigger>
              <Select.Popover>
                <ListBox aria-label={t("keyLabel")}>
                  {view.keys.map((key) => (
                    <ListBox.Item key={key.id} id={key.id} textValue={key.alias || key.prefix}>
                      {t("keyOption", { alias: key.alias || key.prefix, prefix: key.prefix, named: String(Boolean(key.company)), company: key.company })}
                      <ListBox.ItemIndicator />
                    </ListBox.Item>
                  ))}
                  {view.canCreateKey ? (
                    <ListBox.Item key={NEW_KEY} id={NEW_KEY} textValue={t("newKey")}>
                      {t("newKey")}
                      <ListBox.ItemIndicator />
                    </ListBox.Item>
                  ) : null}
                </ListBox>
              </Select.Popover>
              <Description>{t("keyHint")}</Description>
            </Select>
            {keyId === NEW_KEY ? (
              <TextField fullWidth isRequired value={alias} onChange={setAlias} isDisabled={busy} maxLength={80}>
                <Label>{t("newKeyAlias")}</Label>
                <Input autoComplete="off" />
                <Description>{t("newKeyHint")}</Description>
              </TextField>
            ) : null}
          </div>
        ) : (
          <Alert status="danger">
            <Alert.Indicator>
              <KeyRound size={16} aria-hidden />
            </Alert.Indicator>
            <Alert.Content>
              <Alert.Title>{t("noKeysTitle")}</Alert.Title>
              <Alert.Description>{t("noKeys")}</Alert.Description>
            </Alert.Content>
          </Alert>
        )}

        <p className="text-xs break-words text-muted">
          {t("signedInAs", { username: view.account.username, email: view.account.email })}
        </p>

        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onPress={deny} isDisabled={busy}>
            {t("deny")}
          </Button>
          <Button onPress={approve} isDisabled={!canApprove || busy} isPending={busy}>
            {({ isPending }) => (
              <>
                {isPending ? <Spinner color="current" size="sm" /> : null}
                {leaving ? t("returning") : t("allow")}
              </>
            )}
          </Button>
        </div>
      </Card>
    </ConsentShell>
  );
}
