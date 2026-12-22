"use client";

import { useCallback, useState, useTransition } from "react";
import { Alert, Button, Chip, Description, Input, Label, NumberField, Spinner, TextField, toast } from "@heroui/react";
import { useFormatter, useTranslations } from "next-intl";
import { useErrorToast } from "@/components/console/use-error-toast";
import { formats } from "@/i18n/formats";
import { BACKUP_INTERVALS_HOURS, BACKUP_RETENTION_MAX_DAYS, DEFAULT_BACKUP_PREFIX } from "@/lib/backup/options";
import { useActionData } from "@/lib/hooks/use-action-data";
import { isActionFail } from "@/lib/http/action-result";
import { hasPlaceholder } from "@/lib/s3/presets";
import { formatBytes } from "@/lib/utils/bytes";
import type { BackupHealth, BackupSettingsInput, BackupsView } from "@/types/backup";
import type { S3ProbeResult } from "@/types/s3";
import { loadBackupsAction, saveBackupsAction, startBackupAction, testBackupsAction } from "../_action";
import BackupList from "./backup-list";
import BackupSecretNotice from "./backup-secret-notice";
import OptionSelect from "./option-select";
import ProbeAlert, { probeValues } from "./probe-alert";
import { recoverySheet } from "./recovery-sheet";
import SaveBar, { SettingsLead } from "./save-bar";
import { SettingSection, SettingSwitch, SettingText } from "./setting-fields";
import StorageFields from "./storage-fields";
import TabState from "./tab-state";
import { useBackupProgress } from "./use-backup-progress";

const HEALTH_COLOR: Record<BackupHealth, "success" | "warning" | "danger" | "accent" | "default"> = {
  off: "default",
  waiting: "default",
  running: "accent",
  healthy: "success",
  failing: "danger",
  overdue: "warning",
};

function draftOf(view: BackupsView): BackupSettingsInput {
  return { ...view.settings, secret_access_key: "" };
}

function download(name: string, body: string) {
  const url = URL.createObjectURL(new Blob([body], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

export default function BackupsTab() {
  const t = useTranslations("Settings.backups");
  const tStorage = useTranslations("Settings.storage");
  const tSettings = useTranslations("Settings");
  const format = useFormatter();
  const showError = useErrorToast();
  const [draft, setDraft] = useState<BackupSettingsInput | null>(null);
  const [probe, setProbe] = useState<S3ProbeResult | null>(null);
  const [pending, start] = useTransition();
  const [testing, startTest] = useTransition();
  const [requesting, startRequest] = useTransition();
  const page = useActionData(loadBackupsAction);
  const { data: view, setData } = page;
  const progress = useBackupProgress(
    view,
    useCallback((next: BackupsView) => setData(next), [setData]),
  );

  if (!view) return <TabState state={page} />;

  const form = draft ?? draftOf(view);
  const disabled = !view.canManage || pending;
  const endpointPending = hasPlaceholder(form.storage.endpoint);
  const health = progress.active ? "running" : view.health;
  const update = (patch: Partial<BackupSettingsInput>) => {
    setDraft({ ...form, ...patch });
    setProbe(null);
  };

  function save() {
    start(async () => {
      const result = await saveBackupsAction(form);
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
      const result = await testBackupsAction(form);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      setProbe(result);
    });
  }

  function backUpNow() {
    startRequest(async () => {
      progress.started();
      const result = await startBackupAction();
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      setData(result);
    });
  }

  function saveSheet(current: BackupsView) {
    const text = { title: t("sheet.title"), keep: t("sheet.keep"), steps: t("sheet.steps"), after: t("sheet.after") };
    download("llmhub-recovery.txt", recoverySheet(current, text));
  }

  const failure =
    probe && !probe.ok ? (probe.code === "KEYS_MISSING" ? t("destination.keysMissing") : tStorage("probe.failed", probeValues(probe))) : "";

  return (
    <div className="space-y-8">
      <SettingsLead description={t("description")} canManage={view.canManage} />

      <BackupSecretNotice secret={view.secret} />

      {probe ? <ProbeAlert probe={probe} failure={failure} /> : null}

      <SettingSection
        title={t("status.title")}
        subtitle={t("status.subtitle")}
        footer={
          <div className="flex flex-wrap gap-2">
            {view.canManage ? (
              <Button
                variant="secondary"
                isPending={requesting || progress.active}
                isDisabled={!view.storageReady || draft !== null}
                onPress={backUpNow}
              >
                {({ isPending }) => (
                  <>
                    {isPending ? <Spinner color="current" size="sm" /> : null}
                    {t("status.now")}
                  </>
                )}
              </Button>
            ) : null}
            <Button variant="tertiary" isDisabled={!view.storageReady} onPress={() => saveSheet(view)}>
              {t("sheet.download")}
            </Button>
          </div>
        }
      >
        <div className="flex flex-wrap items-center gap-2" role="status">
          <Chip size="sm" variant="soft" color={HEALTH_COLOR[health]}>
            {t("health", { health })}
          </Chip>
          {view.nextAt && !progress.active ? (
            <span className="text-sm text-muted">{t("status.next", { at: new Date(view.nextAt) })}</span>
          ) : null}
        </div>
        <div className="space-y-1 text-sm">
          <p>
            {view.lastSuccess
              ? t("status.last", { at: new Date(view.lastSuccess.startedAt), size: formatBytes(format, view.lastSuccess.bytes) })
              : t("status.never")}
          </p>
          {view.signInsSavedAt ? <p className="text-muted">{t("status.signIns", { at: new Date(view.signInsSavedAt) })}</p> : null}
        </div>
        {view.lastFailure ? (
          <Alert status="danger">
            <Alert.Indicator />
            <Alert.Content className="min-w-0">
              <Alert.Title>{t("status.failed", { at: new Date(view.lastFailure.at) })}</Alert.Title>
              <Alert.Description>{t("error", { code: view.lastFailure.code })}</Alert.Description>
            </Alert.Content>
          </Alert>
        ) : null}
        {view.pruneFailed ? <p className="text-sm text-warning">{t("status.pruneFailed")}</p> : null}
        <p className="text-sm text-muted">{t("sheet.hint")}</p>
      </SettingSection>

      <SettingSection title={t("schedule.title")} subtitle={t("schedule.subtitle")}>
        <SettingSwitch
          label={t("schedule.enabled")}
          isSelected={form.enabled}
          onChange={(enabled) => update({ enabled })}
          isDisabled={disabled}
          hint={t("schedule.enabledHint")}
        />
        <div className="grid gap-4 md:grid-cols-2 md:items-start">
          <OptionSelect
            label={t("schedule.interval")}
            value={String(form.interval_hours)}
            options={BACKUP_INTERVALS_HOURS.map((hours) => ({ id: String(hours), label: t("schedule.every", { hours }) }))}
            onChange={(hours) => update({ interval_hours: Number(hours) })}
            isDisabled={disabled}
          />
          <NumberField
            fullWidth
            value={form.retention_days}
            onChange={(value) => update({ retention_days: Number.isFinite(value) ? value : 1 })}
            minValue={1}
            maxValue={BACKUP_RETENTION_MAX_DAYS}
            step={1}
            formatOptions={formats.number.integer}
            isDisabled={disabled}
          >
            <Label>{t("schedule.retention")}</Label>
            <NumberField.Group>
              <NumberField.DecrementButton />
              <NumberField.Input />
              <NumberField.IncrementButton />
            </NumberField.Group>
            <Description>{t("schedule.retentionHint")}</Description>
          </NumberField>
        </div>
        <SettingSwitch
          label={t("schedule.content")}
          isSelected={form.include_content}
          onChange={(include_content) => update({ include_content })}
          isDisabled={disabled}
          hint={t("schedule.contentHint")}
        />
      </SettingSection>

      <SettingSection title={t("destination.title")} subtitle={t("destination.subtitle")}>
        <StorageFields
          value={form.storage}
          onChange={(patch) => update({ storage: { ...form.storage, ...patch } })}
          isDisabled={disabled}
          prefixPlaceholder={DEFAULT_BACKUP_PREFIX}
        />
        {view.canManage ? (
          <div className="grid gap-4 md:grid-cols-2 md:items-start">
            <SettingText
              label={t("destination.accessKey")}
              value={form.access_key_id}
              onChange={(access_key_id) => update({ access_key_id })}
              isDisabled={disabled}
            />
            <TextField
              fullWidth
              value={form.secret_access_key}
              onChange={(secret_access_key) => update({ secret_access_key })}
              isDisabled={disabled}
            >
              <Label>{t("destination.secretKey")}</Label>
              <Input
                type="password"
                autoComplete="new-password"
                placeholder={t("destination.secretState", { set: view.secretKeySet ? "true" : "false" })}
              />
              <Description>{t("destination.secretHint")}</Description>
            </TextField>
          </div>
        ) : null}
      </SettingSection>

      <SettingSection title={t("stored.title")} subtitle={t("stored.subtitle")}>
        <BackupList backups={view.backups} />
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
                {tStorage("test")}
              </>
            )}
          </Button>
        }
      />
    </div>
  );
}
