"use client";

import { useState, useTransition } from "react";
import {
  Alert,
  Card,
  Checkbox,
  Description,
  Fieldset,
  Input,
  Label,
  ListBox,
  NumberField,
  Select,
  Switch,
  TextField,
  toast,
  useOverlayState,
} from "@heroui/react";
import { Share2 } from "lucide-react";
import { useTranslations } from "next-intl";
import IconTile from "@/components/console/icon-tile";
import StepDialog, { type DialogStep } from "@/components/console/step-dialog";
import { PlanBadge } from "@/components/console/subscription-badge";
import { useErrorToast } from "@/components/console/use-error-toast";
import { kindIcon } from "@/components/providers/kind-icons";
import { StepUpDialog } from "@/components/security/step-up-dialog";
import { formats } from "@/i18n/formats";
import { CONNECT_MAX_CEILING } from "@/lib/connect/protocol";
import { isActionFail } from "@/lib/http/action-result";
import { CONNECT_BUDGET_PERIODS, CONNECT_LABEL_MAX, CONNECT_MAX_RPM } from "@/schemas/connect";
import type {
  ConnectBudgetPeriod,
  ConnectShareCreated,
  ConnectShareView,
  ShareableAccount,
} from "@/types/connect";
import { createConnectShareAction, updateConnectShareAction } from "../_action";
import { CEILING_OPTIONS, reservePercent, sharedAccountIds } from "./connect-view";

export default function ConnectShareDialog({
  state,
  editing,
  accounts,
  gatewayLogs,
  platformPii,
  onCreated,
  onSaved,
}: {
  state: ReturnType<typeof useOverlayState>;
  editing: ConnectShareView | null;
  accounts: ShareableAccount[];
  gatewayLogs: boolean;
  platformPii: boolean;
  onCreated: (result: ConnectShareCreated) => void;
  onSaved: (share: ConnectShareView) => void;
}) {
  const t = useTranslations("HubConnect.share");
  const tProviders = useTranslations("Providers");
  const showError = useErrorToast();
  const settings = editing?.settings ?? null;
  const [label, setLabel] = useState(editing?.label ?? "");
  const [selected, setSelected] = useState<string[]>(() => {
    const known = new Set(accounts.map((account) => account.providerId));
    return editing ? editing.accounts.map((account) => account.providerId).filter((id) => known.has(id)) : [];
  });
  const [ceiling, setCeiling] = useState<number>(editing?.usageCeiling ?? CONNECT_MAX_CEILING);
  const [allowApi, setAllowApi] = useState(settings?.allowApi ?? false);
  const [budget, setBudget] = useState(settings?.budget ?? 0);
  const [budgetPeriod, setBudgetPeriod] = useState<ConnectBudgetPeriod>(settings?.budgetPeriod ?? "monthly");
  const [rpm, setRpm] = useState(settings?.rpm ?? 0);
  const [logContent, setLogContent] = useState(settings?.logContent ?? false);
  const [inspectPii, setInspectPii] = useState(settings?.inspectPii ?? platformPii);
  const [saving, startSave] = useTransition();
  const stepUp = useOverlayState();
  const pending = saving || stepUp.isOpen;
  const subscriptions = accounts.filter((account) => account.pool === "subscription");
  const apiProviders = accounts.filter((account) => account.pool === "api");
  const shared = sharedAccountIds(accounts, selected, allowApi);
  const sharesApi = allowApi && apiProviders.some((account) => shared.includes(account.providerId));
  const budgetMissing = sharesApi && !(Math.round(budget * 100) > 0);
  const apiBefore = new Set(
    editing?.settings.allowApi ? editing.accounts.filter((account) => account.pool === "api").map((account) => account.providerId) : [],
  );
  const addsApi = sharesApi && apiProviders.some((account) => shared.includes(account.providerId) && !apiBefore.has(account.providerId));
  const invalid = !label.trim() || shared.length === 0 || budgetMissing;

  function toggle(id: string, checked: boolean) {
    setSelected((current) => (checked ? [...current, id] : current.filter((item) => item !== id)));
  }

  function payload() {
    return {
      label,
      accountIds: shared,
      usageCeiling: ceiling,
      allowApi,
      budget: Number.isFinite(budget) ? budget : 0,
      budgetPeriod,
      rpm: Number.isFinite(rpm) ? rpm : 0,
      logContent,
      ...(platformPii ? { inspectPii } : {}),
    };
  }

  function saved(share: ConnectShareView) {
    onSaved(share);
    toast(t("saved", { label: share.label }), { variant: "success" });
  }

  function save(close: () => void) {
    if (!editing || addsApi) {
      stepUp.open();
      return;
    }
    startSave(async () => {
      const result = await updateConnectShareAction({ id: editing.id, enabled: editing.enabled, ...payload() });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      saved(result);
      close();
    });
  }

  async function confirmWithCode(code: string): Promise<string | null> {
    if (editing) {
      const result = await updateConnectShareAction({ id: editing.id, enabled: editing.enabled, ...payload(), code });
      if (isActionFail(result)) return result.error;
      saved(result);
    } else {
      const result = await createConnectShareAction({ ...payload(), code });
      if (isActionFail(result)) return result.error;
      onCreated(result);
    }
    state.close();
    return null;
  }

  const accountCards = (list: ShareableAccount[]) => (
    <div className="grid gap-2 sm:grid-cols-2">
      {list.map((account) => {
        const picked = selected.includes(account.providerId);
        return (
          <Card
            key={account.providerId}
            variant="secondary"
            className={picked ? "border border-accent bg-accent/8 p-0" : "border border-transparent p-0"}
          >
            <Checkbox
              isSelected={picked}
              isDisabled={pending}
              onChange={(checked) => toggle(account.providerId, checked)}
              className="h-full w-full"
            >
              <Checkbox.Content className="h-full w-full items-center gap-3 p-3">
                <Checkbox.Control>
                  <Checkbox.Indicator />
                </Checkbox.Control>
                <IconTile icon={kindIcon(account.kind)} tone={picked ? "accent" : "neutral"} />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-sm font-medium break-words text-foreground">{account.account || account.name}</span>
                  <span className="flex flex-wrap items-center gap-1 text-xs font-normal text-muted">
                    {tProviders(account.pool === "api" ? "kindName" : "kindShort", { kind: account.kind })}
                    <PlanBadge plan={account.plan} />
                  </span>
                </span>
              </Checkbox.Content>
            </Checkbox>
          </Card>
        );
      })}
    </div>
  );

  const accountsStep: DialogStep = {
    id: "accounts",
    title: t("step", { step: "accounts" }),
    description: t("stepHint", { step: "accounts" }),
    isValid: label.trim().length > 0,
    content: (
      <>
        <TextField fullWidth value={label} onChange={setLabel} isDisabled={pending} maxLength={CONNECT_LABEL_MAX} isRequired>
          <Label>{t("label")}</Label>
          <Input autoComplete="off" />
          <Description>{t("labelHint")}</Description>
        </TextField>
        <Fieldset className="gap-2">
          <Fieldset.Legend>{t("accounts")}</Fieldset.Legend>
          <Description>{subscriptions.length > 0 ? t("accountsHint") : t("noSubscriptions")}</Description>
          {accountCards(subscriptions)}
        </Fieldset>
        {subscriptions.length > 0 ? (
          <Select selectedKey={String(ceiling)} onSelectionChange={(key) => setCeiling(Number(key))} isDisabled={pending} fullWidth>
            <Label>{t("ceiling")}</Label>
            <Select.Trigger>
              <Select.Value />
              <Select.Indicator />
            </Select.Trigger>
            <Description>{t("ceilingHint")}</Description>
            <Select.Popover>
              <ListBox aria-label={t("ceiling")}>
                {CEILING_OPTIONS.map((option) => (
                  <ListBox.Item
                    key={option}
                    id={String(option)}
                    textValue={t("ceilingOption", { reserve: reservePercent(option) })}
                  >
                    {t("ceilingOption", { reserve: reservePercent(option) })}
                    <ListBox.ItemIndicator />
                  </ListBox.Item>
                ))}
              </ListBox>
            </Select.Popover>
          </Select>
        ) : null}
      </>
    ),
  };

  const apiStep: DialogStep = {
    id: "api",
    title: t("step", { step: "api" }),
    description: t("stepHint", { step: "api" }),
    optional: true,
    isValid: !budgetMissing,
    content: (
      <>
        <Switch isSelected={allowApi} onChange={setAllowApi} isDisabled={pending || apiProviders.length === 0}>
          <Switch.Content>
            <Switch.Control>
              <Switch.Thumb />
            </Switch.Control>
            <Label>{t("allowApi")}</Label>
          </Switch.Content>
          <Description>{apiProviders.length > 0 ? t("allowApiHint") : t("noApiProviders")}</Description>
        </Switch>
        {allowApi ? (
          <>
            <Fieldset className="gap-2">
              <Fieldset.Legend>{t("apiProviders")}</Fieldset.Legend>
              <Description>{t("apiProvidersHint")}</Description>
              {accountCards(apiProviders)}
            </Fieldset>
            <div className="grid gap-4 sm:grid-cols-2 sm:items-start">
              <NumberField
                value={budget}
                onChange={setBudget}
                minValue={0}
                formatOptions={formats.number.money}
                isDisabled={pending}
                isInvalid={budgetMissing}
                isRequired={sharesApi}
                fullWidth
              >
                <Label>{t("budget")}</Label>
                <NumberField.Group>
                  <NumberField.Input />
                </NumberField.Group>
                <Description>{t("budgetHint")}</Description>
              </NumberField>
              <Select
                selectedKey={budgetPeriod}
                onSelectionChange={(key) => {
                  const next = CONNECT_BUDGET_PERIODS.find((period) => period === key);
                  if (next) setBudgetPeriod(next);
                }}
                isDisabled={pending}
                fullWidth
              >
                <Label>{t("budgetPeriod")}</Label>
                <Select.Trigger>
                  <Select.Value />
                  <Select.Indicator />
                </Select.Trigger>
                <Select.Popover>
                  <ListBox aria-label={t("budgetPeriod")}>
                    {CONNECT_BUDGET_PERIODS.map((period) => (
                      <ListBox.Item key={period} id={period} textValue={t("budgetPeriodOption", { period })}>
                        {t("budgetPeriodOption", { period })}
                        <ListBox.ItemIndicator />
                      </ListBox.Item>
                    ))}
                  </ListBox>
                </Select.Popover>
              </Select>
            </div>
            {budgetMissing ? (
              <Alert status="warning">
                <Alert.Indicator />
                <Alert.Content className="min-w-0">
                  <Alert.Title>{t("budgetRequired")}</Alert.Title>
                </Alert.Content>
              </Alert>
            ) : null}
            <NumberField
              value={rpm}
              onChange={setRpm}
              minValue={0}
              maxValue={CONNECT_MAX_RPM}
              step={1}
              isDisabled={pending}
              fullWidth
            >
              <Label>{t("rpm")}</Label>
              <NumberField.Group>
                <NumberField.DecrementButton />
                <NumberField.Input />
                <NumberField.IncrementButton />
              </NumberField.Group>
              <Description>{t("rpmHint")}</Description>
            </NumberField>
          </>
        ) : null}
      </>
    ),
  };

  const privacyStep: DialogStep = {
    id: "privacy",
    title: t("step", { step: "privacy" }),
    description: t("stepHint", { step: "privacy" }),
    optional: true,
    content: (
      <>
        <Switch isSelected={gatewayLogs && logContent} onChange={setLogContent} isDisabled={pending || !gatewayLogs}>
          <Switch.Content>
            <Switch.Control>
              <Switch.Thumb />
            </Switch.Control>
            <Label>{t("logContent")}</Label>
          </Switch.Content>
          <Description>{gatewayLogs ? t("logContentHint") : t("logContentOff")}</Description>
        </Switch>
        <Switch isSelected={platformPii && inspectPii} onChange={setInspectPii} isDisabled={pending || !platformPii}>
          <Switch.Content>
            <Switch.Control>
              <Switch.Thumb />
            </Switch.Control>
            <Label>{t("inspectPii")}</Label>
          </Switch.Content>
          <Description>{platformPii ? t("inspectPiiHint") : t("inspectPiiOff")}</Description>
        </Switch>
      </>
    ),
  };

  return (
    <>
      <StepDialog
        state={state}
        size="lg"
        icon={Share2}
        title={t("title", { mode: editing ? "edit" : "create" })}
        description={t("description")}
        steps={[accountsStep, apiStep, privacyStep]}
        submitLabel={t("submit", { mode: editing ? "edit" : "create" })}
        submitIcon={<Share2 size={16} aria-hidden />}
        pending={pending}
        isSubmitDisabled={invalid}
        onSubmit={save}
      />
      <StepUpDialog
        state={stepUp}
        title={t("stepUpTitle", { mode: editing ? "api" : "create" })}
        description={t("stepUpDescription", { mode: editing ? "api" : "create" })}
        confirmLabel={t("submit", { mode: editing ? "edit" : "create" })}
        onConfirm={confirmWithCode}
      />
    </>
  );
}
