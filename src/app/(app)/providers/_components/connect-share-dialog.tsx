"use client";

import { useState, useTransition } from "react";
import {
  Card,
  Checkbox,
  Description,
  Fieldset,
  Input,
  Label,
  ListBox,
  Select,
  TextField,
  toast,
  useOverlayState,
} from "@heroui/react";
import { Share2 } from "lucide-react";
import { useTranslations } from "next-intl";
import FormDialog from "@/components/console/form-dialog";
import IconTile from "@/components/console/icon-tile";
import { PlanBadge } from "@/components/console/subscription-badge";
import { useErrorToast } from "@/components/console/use-error-toast";
import { kindIcon } from "@/components/providers/kind-icons";
import { StepUpDialog } from "@/components/security/step-up-dialog";
import { CONNECT_MAX_CEILING } from "@/lib/connect/protocol";
import { isActionFail } from "@/lib/http/action-result";
import { CONNECT_LABEL_MAX } from "@/schemas/connect";
import type { ConnectShareCreated, ConnectShareView, ShareableAccount } from "@/types/connect";
import { createConnectShareAction, updateConnectShareAction } from "../_action";
import { CEILING_OPTIONS, reservePercent } from "./connect-view";

export default function ConnectShareDialog({
  state,
  editing,
  accounts,
  onCreated,
  onSaved,
}: {
  state: ReturnType<typeof useOverlayState>;
  editing: ConnectShareView | null;
  accounts: ShareableAccount[];
  onCreated: (result: ConnectShareCreated) => void;
  onSaved: (share: ConnectShareView) => void;
}) {
  const t = useTranslations("HubConnect.share");
  const tProviders = useTranslations("Providers");
  const showError = useErrorToast();
  const [label, setLabel] = useState(editing?.label ?? "");
  const [selected, setSelected] = useState<string[]>(() => {
    const known = new Set(accounts.map((account) => account.providerId));
    return editing ? editing.accounts.map((account) => account.providerId).filter((id) => known.has(id)) : [];
  });
  const [ceiling, setCeiling] = useState<number>(editing?.usageCeiling ?? CONNECT_MAX_CEILING);
  const [saving, startSave] = useTransition();
  const stepUp = useOverlayState();
  const pending = saving || stepUp.isOpen;
  const invalid = !label.trim() || selected.length === 0;

  function toggle(id: string, checked: boolean) {
    setSelected((current) => (checked ? [...current, id] : current.filter((item) => item !== id)));
  }

  function save(close: () => void) {
    if (!editing) {
      stepUp.open();
      return;
    }
    startSave(async () => {
      const result = await updateConnectShareAction({
        id: editing.id,
        label,
        accountIds: selected,
        usageCeiling: ceiling,
        enabled: editing.enabled,
      });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onSaved(result);
      toast(t("saved", { label: result.label }), { variant: "success" });
      close();
    });
  }

  async function createWithCode(code: string): Promise<string | null> {
    const result = await createConnectShareAction({ label, accountIds: selected, usageCeiling: ceiling, code });
    if (isActionFail(result)) return result.error;
    onCreated(result);
    state.close();
    return null;
  }

  return (
    <>
      <FormDialog
        state={state}
        size="lg"
        icon={Share2}
        title={t("title", { mode: editing ? "edit" : "create" })}
        description={t("description")}
        submitLabel={t("submit", { mode: editing ? "edit" : "create" })}
        submitIcon={<Share2 size={16} aria-hidden />}
        pending={pending}
        isSubmitDisabled={invalid}
        onSubmit={save}
      >
        <TextField fullWidth value={label} onChange={setLabel} isDisabled={pending} maxLength={CONNECT_LABEL_MAX} isRequired>
          <Label>{t("label")}</Label>
          <Input autoComplete="off" />
          <Description>{t("labelHint")}</Description>
        </TextField>
        <Fieldset className="gap-2">
          <Fieldset.Legend>{t("accounts")}</Fieldset.Legend>
          <Description>{t("accountsHint")}</Description>
          <div className="grid gap-2 sm:grid-cols-2">
            {accounts.map((account) => {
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
                          {tProviders("kindShort", { kind: account.kind })}
                          <PlanBadge plan={account.plan} />
                        </span>
                      </span>
                    </Checkbox.Content>
                  </Checkbox>
                </Card>
              );
            })}
          </div>
        </Fieldset>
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
      </FormDialog>
      <StepUpDialog
        state={stepUp}
        title={t("stepUpTitle")}
        description={t("stepUpDescription")}
        confirmLabel={t("submit", { mode: "create" })}
        onConfirm={createWithCode}
      />
    </>
  );
}
