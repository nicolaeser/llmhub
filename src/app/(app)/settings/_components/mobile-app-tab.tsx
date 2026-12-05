"use client";

import { useState, useTransition } from "react";
import { Alert, Button, Checkbox, CheckboxGroup, Description, Input, Label, TextField, toast } from "@heroui/react";
import { useTranslations } from "next-intl";
import ChoiceCards from "@/components/console/choice-cards";
import { useErrorToast } from "@/components/console/use-error-toast";
import { useRoleName } from "@/components/security/use-role-name";
import { useActionData } from "@/lib/hooks/use-action-data";
import { isActionFail } from "@/lib/http/action-result";
import type { MobileAppSettingsInput, MobileAppSettingsView } from "@/types/app-api";
import { loadMobileAppSettingsAction, saveMobileAppSettingsAction } from "../_action";
import OptionSelect from "./option-select";
import SaveBar, { SettingsLead } from "./save-bar";
import { SettingSection, SettingSwitch } from "./setting-fields";
import TabState from "./tab-state";

const LOCK_DELAYS = [60, 300, 900, 1800, 3600] as const;

function inputOf(view: MobileAppSettingsView): MobileAppSettingsInput {
  return {
    enabled: view.enabled,
    push: view.push,
    backgroundVerification: view.backgroundVerification,
    allowedRoleIds: view.allowedRoleIds,
    pushDetail: view.pushDetail,
    requireAppLock: view.requireAppLock,
    lockAfterSeconds: view.lockAfterSeconds,
  };
}

export default function MobileAppTab() {
  const t = useTranslations("Settings.mobileApp");
  const tSettings = useTranslations("Settings");
  const roleName = useRoleName();
  const showError = useErrorToast();
  const [draft, setDraft] = useState<MobileAppSettingsInput | null>(null);
  const [pending, start] = useTransition();
  const page = useActionData(loadMobileAppSettingsAction);
  const { data: view, setData } = page;

  if (!view) return <TabState state={page} />;

  const form = draft ?? inputOf(view);
  const disabled = !view.canManage || pending;
  const update = (patch: Partial<MobileAppSettingsInput>) => setDraft({ ...form, ...patch });
  const clearsToken = form.expoAccessToken === null;
  const lockOptions = [...new Set<number>([...LOCK_DELAYS, form.lockAfterSeconds])]
    .sort((a, b) => a - b)
    .map((seconds) => ({ id: String(seconds), label: t("lock.delay", { minutes: Math.round(seconds / 60) }) }));

  function save() {
    start(async () => {
      const result = await saveMobileAppSettingsAction(form);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      setData(result);
      setDraft(null);
      toast(tSettings("saved"), { variant: "success" });
    });
  }

  return (
    <div className="space-y-8">
      <SettingsLead description={t("description")} canManage={view.canManage} />

      <SettingSection title={t("access.title")} subtitle={t("access.subtitle")}>
        <SettingSwitch
          label={t("access.enabled")}
          isSelected={form.enabled}
          onChange={(enabled) => update({ enabled })}
          isDisabled={disabled}
          hint={t("access.enabledHint", { count: view.appSessions })}
        />
        {view.enabled && !form.enabled && view.appSessions > 0 ? (
          <Alert status="warning">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>{t("access.endsSessions", { count: view.appSessions })}</Alert.Description>
            </Alert.Content>
          </Alert>
        ) : null}
        <SettingSwitch
          label={t("access.limitRoles")}
          isSelected={form.allowedRoleIds !== null}
          onChange={(limited) => update({ allowedRoleIds: limited ? [] : null })}
          isDisabled={disabled}
          hint={t("access.limitRolesHint")}
        />
        {form.allowedRoleIds !== null ? (
          <CheckboxGroup
            value={form.allowedRoleIds}
            onChange={(allowedRoleIds) => update({ allowedRoleIds })}
            isDisabled={disabled}
          >
            <Label>{t("access.roles")}</Label>
            {view.roles.map((role) => (
              <Checkbox key={role.id} value={role.id}>
                <Checkbox.Content>
                  <Checkbox.Control>
                    <Checkbox.Indicator />
                  </Checkbox.Control>
                  <Label>{roleName(role)}</Label>
                </Checkbox.Content>
              </Checkbox>
            ))}
            <Description>{t("access.ownerAlways")}</Description>
          </CheckboxGroup>
        ) : null}
      </SettingSection>

      <SettingSection title={t("push.title")} subtitle={t("push.subtitle")}>
        <SettingSwitch
          label={t("push.enabled")}
          isSelected={form.push}
          onChange={(push) => update({ push })}
          isDisabled={disabled}
        />
        <Alert status="default">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t("push.thirdPartyTitle")}</Alert.Title>
            <Alert.Description>{t("push.thirdParty")}</Alert.Description>
          </Alert.Content>
        </Alert>
        <ChoiceCards
          label={t("push.detail")}
          value={form.pushDetail}
          options={(["full", "minimal"] as const).map((detail) => ({
            id: detail,
            label: t("push.detailOption", { detail }),
            hint: t("push.detailHint", { detail }),
          }))}
          onChange={(pushDetail) => update({ pushDetail })}
          isDisabled={disabled}
          columns={2}
        />
        {view.canManage ? (
          <div className="space-y-3">
            <TextField
              fullWidth
              value={clearsToken ? "" : (form.expoAccessToken ?? "")}
              onChange={(expoAccessToken) => update({ expoAccessToken: expoAccessToken || undefined })}
              isDisabled={disabled || clearsToken}
            >
              <Label>{t("push.token")}</Label>
              <Input
                type="password"
                autoComplete="off"
                placeholder={t("push.tokenState", { set: view.expoAccessTokenSet && !clearsToken ? "true" : "false" })}
              />
              <Description>{t("push.tokenHint")}</Description>
            </TextField>
            {view.expoAccessTokenSet ? (
              <Button
                size="sm"
                variant={clearsToken ? "secondary" : "danger-soft"}
                isDisabled={disabled}
                onPress={() => update({ expoAccessToken: clearsToken ? undefined : null })}
              >
                {clearsToken ? t("push.keepToken") : t("push.clearToken")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </SettingSection>

      <SettingSection title={t("verification.title")} subtitle={t("verification.subtitle")}>
        <SettingSwitch
          label={t("verification.enabled")}
          isSelected={form.backgroundVerification}
          onChange={(backgroundVerification) => update({ backgroundVerification })}
          isDisabled={disabled}
          hint={t("verification.hint")}
        />
      </SettingSection>

      <SettingSection title={t("lock.title")} subtitle={t("lock.subtitle")}>
        <SettingSwitch
          label={t("lock.enabled")}
          isSelected={form.requireAppLock}
          onChange={(requireAppLock) => update({ requireAppLock })}
          isDisabled={disabled}
        />
        <OptionSelect
          label={t("lock.after")}
          value={String(form.lockAfterSeconds)}
          options={lockOptions}
          onChange={(value) => update({ lockAfterSeconds: Number(value) })}
          isDisabled={disabled || !form.requireAppLock}
        />
        <p className="text-sm text-muted">{t("lock.honest")}</p>
      </SettingSection>
      <SaveBar canManage={view.canManage} pending={pending} onSave={save} />
    </div>
  );
}
