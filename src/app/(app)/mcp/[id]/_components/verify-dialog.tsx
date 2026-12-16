"use client";

import { useEffect, useState, useTransition } from "react";
import { Description, Label, ListBox, Select, Switch, type useOverlayState } from "@heroui/react";
import { ShieldCheck } from "lucide-react";
import { useTranslations } from "next-intl";
import FormDialog from "@/components/console/form-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import { VERIFY_MAX_CALLS } from "@/schemas/mcp-verify";
import type { McpInstanceView, McpServerView } from "@/types/mcp";
import type { McpVerifyResult } from "@/types/mcp-verify";
import { listMcpInstancesAction, verifyHostedServerAction } from "../../_action";

const SERVER = "server";

export default function VerifyDialog({
  state,
  server,
  onVerified,
}: {
  state: ReturnType<typeof useOverlayState>;
  server: McpServerView;
  onVerified: (result: McpVerifyResult) => void;
}) {
  const t = useTranslations("Mcp");
  const showError = useErrorToast();
  const [instances, setInstances] = useState<McpInstanceView[]>([]);
  const [target, setTarget] = useState(SERVER);
  const [allowReadPosts, setAllowReadPosts] = useState(false);
  const [pending, startVerify] = useTransition();
  const hasInstances = server.instanceCount.total > 0;

  useEffect(() => {
    if (!state.isOpen || !hasInstances) return;
    let active = true;
    void listMcpInstancesAction({ serverId: server.id }).then((result) => {
      if (!active || isActionFail(result)) return;
      setInstances(result.instances.filter((instance) => instance.enabled));
    });
    return () => {
      active = false;
    };
  }, [state.isOpen, hasInstances, server.id]);

  function submit(close: () => void) {
    startVerify(async () => {
      const result = await verifyHostedServerAction({
        serverId: server.id,
        instanceId: target === SERVER ? null : target,
        allowReadPosts,
      });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onVerified(result);
      close();
    });
  }

  return (
    <FormDialog
      state={state}
      icon={ShieldCheck}
      title={t("verify.title")}
      description={t("verify.description", { max: VERIFY_MAX_CALLS })}
      submitLabel={t("verify.run")}
      submitIcon={<ShieldCheck size={14} aria-hidden />}
      pending={pending}
      onSubmit={submit}
    >
      {instances.length ? (
        <Select fullWidth selectedKey={target} onSelectionChange={(key) => setTarget(String(key ?? SERVER))} isDisabled={pending}>
          <Label>{t("verify.target")}</Label>
          <Select.Trigger>
            <Select.Value />
            <Select.Indicator />
          </Select.Trigger>
          <Select.Popover>
            <ListBox>
              <ListBox.Item key={SERVER} id={SERVER} textValue={t("verify.serverCredentials")}>
                {t("verify.serverCredentials")}
                <ListBox.ItemIndicator />
              </ListBox.Item>
              {instances.map((instance) => {
                const label = t("verify.instance", { scope: instance.scope, name: instance.name || instance.slug, company: instance.orgLabel });
                return (
                  <ListBox.Item key={instance.id} id={instance.id} textValue={label}>
                    {label}
                    <ListBox.ItemIndicator />
                  </ListBox.Item>
                );
              })}
            </ListBox>
          </Select.Popover>
          <Description>{t("verify.targetHint")}</Description>
        </Select>
      ) : null}
      <Switch isSelected={allowReadPosts} onChange={setAllowReadPosts} isDisabled={pending}>
        <Switch.Content>
          <Switch.Control>
            <Switch.Thumb />
          </Switch.Control>
          <Label>{t("verify.allowReadPosts")}</Label>
        </Switch.Content>
        <Description>{t("verify.allowReadPostsHint")}</Description>
      </Switch>
      {pending ? (
        <output aria-live="polite" className="text-sm text-muted">
          {t("verify.running")}
        </output>
      ) : null}
    </FormDialog>
  );
}
