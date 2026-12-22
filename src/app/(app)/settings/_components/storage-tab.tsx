"use client";

import { useState, useTransition } from "react";
import { Button, Chip, Disclosure, Spinner, toast } from "@heroui/react";

import { useTranslations } from "next-intl";
import { SettingSection, SettingText } from "./setting-fields";
import { useErrorToast } from "@/components/console/use-error-toast";
import { hasPlaceholder } from "@/lib/s3/presets";
import { useActionData } from "@/lib/hooks/use-action-data";
import { isActionFail } from "@/lib/http/action-result";
import type { S3ProbeResult, S3Settings } from "@/types/s3";
import { loadStorageSettingsAction, saveStorageSettingsAction, testStorageSettingsAction } from "../_action";
import ProbeAlert, { probeValues } from "./probe-alert";
import SaveBar, { SettingsLead } from "./save-bar";
import StorageFields from "./storage-fields";
import TabState from "./tab-state";

export default function StorageTab() {
  const t = useTranslations("Settings.storage");
  const tSettings = useTranslations("Settings");
  const showError = useErrorToast();
  const [draft, setDraft] = useState<S3Settings | null>(null);
  const [probe, setProbe] = useState<S3ProbeResult | null>(null);
  const [pending, start] = useTransition();
  const [testing, startTest] = useTransition();
  const page = useActionData(loadStorageSettingsAction);
  const { data: view, setData } = page;

  if (!view) return <TabState state={page} />;

  const settings = draft ?? view.settings;
  const disabled = !view.canManage || pending;
  const endpointPending = hasPlaceholder(settings.endpoint);
  const update = (patch: Partial<S3Settings>) => {
    setDraft({ ...settings, ...patch });
    setProbe(null);
  };

  function save() {
    start(async () => {
      const result = await saveStorageSettingsAction(settings);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      setData(result);
      setDraft(null);
      toast(tSettings("saved"), { variant: "success" });
    });
  }

  function test() {
    startTest(async () => {
      const result = await testStorageSettingsAction(settings);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      setProbe(result);
    });
  }

  return (
    <div className="space-y-8">
      <SettingsLead description={t("description")} canManage={view.canManage} />

      {probe ? <ProbeAlert probe={probe} failure={probe.ok ? "" : t("probe.failed", probeValues(probe))} /> : null}

      <SettingSection title={t("bucket.title")} subtitle={t("bucket.subtitle")}>
        <div className="flex flex-wrap items-center gap-3">
          <Chip size="sm" variant="soft" color={view.active ? "success" : "default"}>
            {t("state", { active: view.active ? "true" : "false" })}
          </Chip>
        </div>
        <StorageFields value={settings} onChange={update} isDisabled={disabled} prefixPlaceholder="llmhub" />
        <Disclosure>
          <Disclosure.Heading>
            <Disclosure.Trigger className="flex w-full items-center justify-between gap-2 text-sm text-muted">
              {tSettings("advanced")}
              <Disclosure.Indicator />
            </Disclosure.Trigger>
          </Disclosure.Heading>
          <Disclosure.Content>
            <Disclosure.Body className="pt-3">
              <SettingText
                label={t("field", { field: "public_base_url" })}
                value={settings.public_base_url}
                onChange={(public_base_url) => update({ public_base_url })}
                isDisabled={disabled}
                placeholder="https://files.example.com"
                hint={t("publicHint")}
              />
            </Disclosure.Body>
          </Disclosure.Content>
        </Disclosure>
      </SettingSection>

      <SettingSection title={t("keys.title")} subtitle={t("keys.subtitle")}>
        <div className="flex flex-col gap-3">
          <ul className="min-w-0 flex-1 divide-y divide-border">
            {(["S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"] as const).map((name) => {
              const set = name === "S3_ACCESS_KEY_ID" ? view.keys.accessKeyId : view.keys.secretAccessKey;
              return (
                <li key={name} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm first:pt-0 last:pb-0">
                  <code className="font-mono text-xs">{name}</code>
                  <Chip size="sm" variant="soft" color={set ? "success" : "warning"}>
                    {t("keys.state", { set: set ? "true" : "false" })}
                  </Chip>
                </li>
              );
            })}
          </ul>
        </div>
        <p className="text-xs text-muted">{t("keys.hint")}</p>
      </SettingSection>
      <SaveBar
        canManage={view.canManage}
        pending={pending}
        isDisabled={endpointPending}
        onSave={save}
        extra={
          <Button variant="secondary" isPending={testing} isDisabled={endpointPending || pending} onPress={test}>
            {({ isPending }) => (
              <>
                {isPending ? <Spinner color="current" size="sm" /> : null}
                {t("test")}
              </>
            )}
          </Button>
        }
      />
    </div>
  );
}
