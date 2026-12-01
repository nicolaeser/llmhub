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
} from "@heroui/react";
import { Save } from "lucide-react";
import { useTranslations } from "next-intl";
import CopyButton from "@/components/console/copy-button";
import IconTile from "@/components/console/icon-tile";
import SearchSelect from "@/components/console/search-select";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import { S3_PRESET_IDS } from "@/lib/s3/presets";
import { PROVIDER_INFO, SECRET_FIELDS } from "@/schemas/knowledge-sync";
import type { ConnectionProvider, KnowledgeConnectionView } from "@/types/knowledge";
import type { KnowledgeConnectionList } from "@/types/knowledge-sync";
import { createKnowledgeConnectionAction, updateKnowledgeConnectionAction } from "../_action";
import { PROVIDER_ICONS, selectKey } from "./connection-meta";

type FieldSpec = { key: string; kind: "text" | "url" | "select"; options?: readonly string[]; required?: boolean; initial?: string };

const PLATFORM = ":platform";

const FIELDS: Record<ConnectionProvider, readonly FieldSpec[]> = {
  s3: [
    { key: "preset", kind: "select", options: S3_PRESET_IDS, initial: "aws" },
    { key: "endpoint", kind: "url" },
    { key: "region", kind: "text", initial: "us-east-1" },
    { key: "addressing", kind: "select", options: ["auto", "path", "virtual-hosted"], initial: "auto" },
    { key: "accessKeyId", kind: "text", required: true },
  ],
  webdav: [
    { key: "flavor", kind: "select", options: ["nextcloud", "webdav"], initial: "nextcloud" },
    { key: "baseUrl", kind: "url", required: true },
    { key: "username", kind: "text", required: true },
  ],
  git: [
    { key: "flavor", kind: "select", options: ["github", "gitlab"], initial: "github" },
    { key: "baseUrl", kind: "url" },
  ],
  google_drive: [{ key: "clientId", kind: "text", required: true }],
  onedrive: [
    { key: "mode", kind: "select", options: ["delegated", "app"], initial: "delegated" },
    { key: "tenantId", kind: "text", required: true },
    { key: "clientId", kind: "text", required: true },
  ],
  confluence: [
    { key: "flavor", kind: "select", options: ["cloud", "datacenter"], initial: "cloud" },
    { key: "baseUrl", kind: "url", required: true },
    { key: "email", kind: "text" },
  ],
  notion: [],
  wikijs: [{ key: "baseUrl", kind: "url", required: true }],
};

function initialConfig(provider: ConnectionProvider, editing: KnowledgeConnectionView | null): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of FIELDS[provider]) {
    const stored = editing?.config[field.key];
    values[field.key] = typeof stored === "string" ? stored : (field.initial ?? "");
  }
  return values;
}

function OptionSelect({
  label,
  value,
  options,
  optionLabel,
  hint,
  onChange,
  isDisabled,
}: {
  label: string;
  value: string;
  options: readonly string[];
  optionLabel: (value: string) => string;
  hint: string;
  onChange: (value: string) => void;
  isDisabled: boolean;
}) {
  return (
    <Select fullWidth selectedKey={value} onSelectionChange={(key) => onChange(String(key))} isDisabled={isDisabled}>
      <Label>{label}</Label>
      <Select.Trigger>
        <Select.Value />
        <Select.Indicator />
      </Select.Trigger>
      <Select.Popover>
        <ListBox aria-label={label}>
          {options.map((option) => (
            <ListBox.Item key={option} id={option} textValue={optionLabel(option)}>
              {optionLabel(option)}
              <ListBox.ItemIndicator />
            </ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
      {hint ? <Description>{hint}</Description> : null}
    </Select>
  );
}

export default function ConnectionForm({
  provider,
  editing,
  meta,
  onSaved,
  onCancel,
}: {
  provider: ConnectionProvider;
  editing: KnowledgeConnectionView | null;
  meta: Pick<KnowledgeConnectionList, "companies" | "company" | "canInternal" | "redirectUri" | "oauthReady">;
  onSaved: (connection: KnowledgeConnectionView) => void;
  onCancel: () => void;
}) {
  const t = useTranslations("KnowledgeSync");
  const showError = useErrorToast();
  const [name, setName] = useState(editing?.name ?? "");
  const [orgId, setOrgId] = useState(editing?.orgId ?? meta.company ?? (meta.companies.length === 1 ? meta.companies[0]!.id : PLATFORM));
  const [config, setConfig] = useState(() => initialConfig(provider, editing));
  const [secret, setSecret] = useState<Record<string, string>>({});
  const [internal, setInternal] = useState(editing?.config.internal === true);
  const [pending, start] = useTransition();
  const info = PROVIDER_INFO[provider];
  const keepsSecret = Boolean(editing?.hasSecret);
  const secretFields = SECRET_FIELDS[provider];
  const authCode = provider === "google_drive" || (provider === "onedrive" && config.mode !== "app");
  const emailNeeded = provider === "confluence" && config.flavor === "cloud";
  const missing =
    !name.trim() ||
    FIELDS[provider].some((field) => field.required && !config[field.key]?.trim()) ||
    (emailNeeded && !config.email?.trim()) ||
    (!keepsSecret && secretFields.some((field) => !secret[field]?.trim()));
  const companyItems = [
    ...(meta.company ? [] : [{ id: PLATFORM, label: t("form.platform") }]),
    ...meta.companies.map((company) => ({ id: company.id, label: company.alias })),
  ];

  function save() {
    start(async () => {
      const shared = { name: name.trim(), config, secret, internal };
      const result = editing
        ? await updateKnowledgeConnectionAction({ id: editing.id, ...shared })
        : await createKnowledgeConnectionAction({ ...shared, provider, orgId: orgId === PLATFORM ? null : orgId });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      toast(t("form.saved"), { variant: "success" });
      onSaved(result.connection);
    });
  }

  return (
    <div className="flex flex-col gap-4">
      <Card variant="secondary" className="flex-row items-center gap-3">
        <IconTile icon={PROVIDER_ICONS[provider]} size="lg" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">{t("providers.name", { provider })}</p>
          <p className="text-xs text-muted">{t("providers.hint", { provider })}</p>
        </div>
      </Card>
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField fullWidth isRequired value={name} onChange={setName} isDisabled={pending} maxLength={80}>
          <Label>{t("form.name")}</Label>
          <Input autoComplete="off" placeholder={t("providers.name", { provider })} />
        </TextField>
        {!editing && companyItems.length > 1 ? (
          <SearchSelect label={t("form.company")} items={companyItems} value={orgId} onChange={setOrgId} isDisabled={pending} />
        ) : null}
      </div>
      {FIELDS[provider].length ? (
        <div className="grid gap-4 sm:grid-cols-2">
          {FIELDS[provider].map((field) =>
            field.kind === "select" ? (
              <OptionSelect
                key={field.key}
                label={t("form.field", { field: field.key })}
                value={config[field.key] ?? ""}
                options={field.options ?? []}
                optionLabel={(value) => t("form.option", { field: field.key, value: selectKey(value) })}
                hint={t("form.fieldHint", { field: field.key, provider })}
                onChange={(value) => setConfig((current) => ({ ...current, [field.key]: value }))}
                isDisabled={pending}
              />
            ) : (
              <TextField
                key={field.key}
                fullWidth
                isRequired={field.required || (field.key === "email" && emailNeeded)}
                value={config[field.key] ?? ""}
                onChange={(value) => setConfig((current) => ({ ...current, [field.key]: value }))}
                isDisabled={pending}
              >
                <Label>{t("form.field", { field: field.key })}</Label>
                <Input
                  type={field.kind === "url" ? "url" : "text"}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={t("form.placeholder", { field: field.key, provider, flavor: selectKey(config.flavor ?? "") })}
                />
                <Description>{t("form.fieldHint", { field: field.key, provider })}</Description>
              </TextField>
            ),
          )}
        </div>
      ) : null}
      {secretFields.map((field) => (
        <TextField
          key={field}
          fullWidth
          isRequired={!keepsSecret}
          value={secret[field] ?? ""}
          onChange={(value) => setSecret((current) => ({ ...current, [field]: value }))}
          isDisabled={pending}
        >
          <Label>{t("form.field", { field })}</Label>
          <Input type="password" autoComplete="new-password" placeholder={keepsSecret ? t("form.secretKeep") : ""} />
          <Description>{t("form.fieldHint", { field, provider })}</Description>
        </TextField>
      ))}
      {authCode ? (
        meta.oauthReady ? (
          <Card variant="secondary" className="gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <p className="text-sm font-medium text-foreground">{t("form.redirectUri")}</p>
                <code className="font-mono text-xs break-all text-foreground">{meta.redirectUri}</code>
              </div>
              <CopyButton text={meta.redirectUri} label={t("form.copyRedirect")} variant="secondary" />
            </div>
            <p className="text-xs text-muted">{t("form.redirectHint", { provider })}</p>
          </Card>
        ) : (
          <Alert status="warning">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>{t("form.oauthHttpsTitle")}</Alert.Title>
              <Alert.Description>{t("form.oauthHttps")}</Alert.Description>
            </Alert.Content>
          </Alert>
        )
      ) : null}
      {meta.canInternal && info.baseUrl !== "none" ? (
        <Alert status="default">
          <Alert.Indicator />
          <Alert.Content className="min-w-0 gap-3">
            <div>
              <Alert.Title>{t("form.internal")}</Alert.Title>
              <Alert.Description>{t("form.internalHint")}</Alert.Description>
            </div>
            <Switch isSelected={internal} onChange={setInternal} isDisabled={pending}>
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
                <Label>{t("form.internalAllow")}</Label>
              </Switch.Content>
            </Switch>
          </Alert.Content>
        </Alert>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="tertiary" onPress={onCancel} isDisabled={pending}>
          {t("back")}
        </Button>
        <Button onPress={save} isPending={pending} isDisabled={missing}>
          {({ isPending }) => (
            <>
              {isPending ? <Spinner color="current" size="sm" /> : <Save size={16} aria-hidden />}
              {t("form.save")}
            </>
          )}
        </Button>
      </div>
    </div>
  );
}
