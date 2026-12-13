"use client";

import { useState } from "react";
import { Button, Dropdown, Label, toast } from "@heroui/react";
import { ChevronDown } from "lucide-react";
import { useTranslations } from "next-intl";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isSignInKind } from "@/lib/gateway/upstreams/provider-kinds";
import { isActionFail, settleAction } from "@/lib/http/action-result";
import type { DeploymentHealthView } from "@/types/provider-health";
import { resetCooldownAction } from "../_action";

export default function ResetCooldown({
  row,
  onReset,
}: {
  row: DeploymentHealthView;
  onReset: (cleared: string[]) => void;
}) {
  const t = useTranslations("ProviderHealth.reset");
  const showError = useErrorToast();
  const [pending, setPending] = useState(false);
  const account = row.providerId && isSignInKind(row.kind) ? row.providerId : null;

  async function reset(scope: "endpoint" | "account") {
    const id = scope === "account" ? account : row.id;
    if (!id || pending) return;
    setPending(true);
    const result = await settleAction(() => resetCooldownAction({ scope, id }));
    setPending(false);
    if (isActionFail(result)) return showError(result.error);
    if (result.unknown) return toast(t("unknown"), { variant: "warning" });
    if (result.cleared.length) onReset(result.cleared);
    toast(t("result", { count: result.cleared.length, blocked: result.blocked }), {
      variant: result.blocked ? "warning" : "success",
    });
  }

  const label = t("label", { model: row.model, provider: row.account || row.provider || row.alias });
  if (!account) {
    return (
      <Button size="sm" variant="ghost" aria-label={label} isPending={pending} onPress={() => void reset("endpoint")}>
        {t("button")}
      </Button>
    );
  }
  return (
    <Dropdown>
      <Button size="sm" variant="ghost" aria-label={label} isPending={pending}>
        {t("button")}
        <ChevronDown size={14} aria-hidden />
      </Button>
      <Dropdown.Popover placement="bottom end">
        <Dropdown.Menu aria-label={label} onAction={(key) => void reset(key === "account" ? "account" : "endpoint")}>
          <Dropdown.Item id="endpoint" textValue={t("endpoint")}>
            <Label>{t("endpoint")}</Label>
          </Dropdown.Item>
          <Dropdown.Item id="account" textValue={t("account")}>
            <Label>{t("account")}</Label>
          </Dropdown.Item>
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}
