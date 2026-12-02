"use client";

import { useEffect, useState, useTransition } from "react";
import {
  Card,
  Checkbox,
  Chip,
  Description,
  Input,
  Label,
  ListBox,
  Select,
  TextField,
  type useOverlayState,
} from "@heroui/react";
import { Blocks, KeyRound } from "lucide-react";
import { useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import MultiPicker from "@/components/console/multi-picker";
import { SectionLoading } from "@/components/console/page-status";
import StepDialog from "@/components/console/step-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import AccessLevelField from "@/components/mcp/access-level-field";
import { ExpiryField, IpAllowlistField } from "@/components/keys/key-fields";
import { invalidIps, splitList } from "@/lib/keys/draft";
import { isActionFail } from "@/lib/http/action-result";
import { MCP_SYSTEM_PATH } from "@/lib/mcp/endpoint-paths";
import { levelRank } from "@/lib/mcp/resolve";
import { tokenTargetKey } from "@/lib/mcp/token-target";
import type { Permission } from "@/types/auth";
import type {
  McpGrantableKnowledgeBase,
  McpGrantableServer,
  McpIssuedToken,
  McpRuleAccess,
  McpTokenTarget,
  McpTokenTargetOption,
  SystemPermissionChoice,
} from "@/types/mcp";
import { createMcpTokenAction, loadMcpTokenKnowledgeBasesAction, loadMcpTokenServersAction } from "../_action";
import SystemPermissionsField from "@/components/mcp/system-permissions-field";

type Loaded = { key: string; servers: McpGrantableServer[]; knowledgeBases: McpGrantableKnowledgeBase[] };

function withinCeiling(access: McpRuleAccess, server: McpGrantableServer | undefined): boolean {
  if (!server) return false;
  return access === "inherit" || (access !== "none" && levelRank(access) <= levelRank(server.level));
}

export default function TokenCreateDialog({
  state,
  targets,
  systemChoices,
  onCreated,
}: {
  state: ReturnType<typeof useOverlayState>;
  targets: McpTokenTargetOption[];
  systemChoices: SystemPermissionChoice[];
  onCreated: (issued: McpIssuedToken) => void;
}) {
  const t = useTranslations("Mcp.tokens.create");
  const tAccess = useTranslations("Mcp.access");
  const tSystem = useTranslations("Mcp.system");
  const showError = useErrorToast();
  const [name, setName] = useState("");
  const [target, setTarget] = useState<McpTokenTarget>(targets[0]?.target ?? { kind: "self" });
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [chosen, setChosen] = useState<Record<string, McpRuleAccess>>({});
  const [systemPermissions, setSystemPermissions] = useState<Permission[]>([]);
  const [bases, setBases] = useState<string[]>([]);
  const [days, setDays] = useState(90);
  const [ips, setIps] = useState("");
  const [pending, startCreate] = useTransition();
  const currentKey = tokenTargetKey(target);

  useEffect(() => {
    if (!state.isOpen) return;
    let active = true;
    Promise.all([loadMcpTokenServersAction(target), loadMcpTokenKnowledgeBasesAction(target)]).then(([servers, knowledgeBases]) => {
      if (!active) return;
      const failed = isActionFail(servers) ? servers : isActionFail(knowledgeBases) ? knowledgeBases : null;
      if (failed) showError(failed.error);
      setLoaded({
        key: currentKey,
        servers: isActionFail(servers) ? [] : servers,
        knowledgeBases: isActionFail(knowledgeBases) ? [] : knowledgeBases,
      });
    });
    return () => {
      active = false;
    };
  }, [state.isOpen, currentKey, target, showError]);

  const current = loaded?.key === currentKey ? loaded : null;
  const servers = current?.servers ?? null;
  const knowledgeBases = current?.knowledgeBases ?? [];
  const byId = new Map((servers ?? []).map((server) => [server.serverId, server]));
  const selected = Object.entries(chosen);
  const pickedBases = bases.filter((id) => knowledgeBases.some((base) => base.id === id));
  const offersSystem = target.kind === "self" && systemChoices.length > 0;
  const offersKnowledge = knowledgeBases.length > 0;
  const grantsAnything = selected.length > 0 || pickedBases.length > 0 || (offersSystem && systemPermissions.length > 0);
  const serversValid =
    (selected.length > 0 || offersSystem || offersKnowledge) && selected.every(([serverId, access]) => withinCeiling(access, byId.get(serverId)));
  const limitsValid = invalidIps(ips).length === 0;
  const owner = targets.find((option) => tokenTargetKey(option.target) === currentKey);

  function chooseTarget(key: string) {
    const next = targets.find((option) => tokenTargetKey(option.target) === key);
    if (!next || key === currentKey) return;
    setTarget(next.target);
    setChosen({});
    setSystemPermissions([]);
    setBases([]);
  }

  function toggle(serverId: string, on: boolean) {
    setChosen((current) => {
      const next = { ...current };
      if (on) next[serverId] = byId.get(serverId)?.usefulFrom ?? "read";
      else delete next[serverId];
      return next;
    });
  }

  function submit(close: () => void) {
    startCreate(async () => {
      const result = await createMcpTokenAction({
        name,
        target,
        servers: selected.map(([serverId, access]) => ({ serverId, access })),
        knowledgeStoreIds: pickedBases,
        days,
        allowedIps: splitList(ips),
        systemPermissions: offersSystem ? systemPermissions : [],
      });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      close();
      onCreated(result);
    });
  }

  return (
    <StepDialog
      state={state}
      size="xl"
      icon={KeyRound}
      title={t("title")}
      description={t("description")}
      submitLabel={t("submit")}
      pending={pending}
      onSubmit={submit}
      steps={[
        {
          id: "basics",
          title: t("basics"),
          description: t("basicsHint"),
          isValid: name.trim().length > 0,
          content: (
            <div className="space-y-4">
              <TextField fullWidth isRequired autoFocus value={name} onChange={setName} maxLength={80} isDisabled={pending}>
                <Label>{t("name")}</Label>
                <Input placeholder={t("namePlaceholder")} />
                <Description>{t("nameHint")}</Description>
              </TextField>
              {targets.length > 1 ? (
                <Select fullWidth selectedKey={currentKey} onSelectionChange={(key) => chooseTarget(String(key))} isDisabled={pending}>
                  <Label>{t("owner")}</Label>
                  <Select.Trigger>
                    <Select.Value />
                    <Select.Indicator />
                  </Select.Trigger>
                  <Select.Popover>
                    <ListBox aria-label={t("owner")}>
                      {targets.map((option) => (
                        <ListBox.Item
                          key={tokenTargetKey(option.target)}
                          id={tokenTargetKey(option.target)}
                          textValue={option.label}
                        >
                          <div className="min-w-0">
                            <p className="break-words">
                              {option.target.kind === "self" ? t("ownerSelf", { name: option.label }) : option.label}
                            </p>
                            <p className="text-xs text-muted">
                              {t("ownerKind", { kind: option.target.kind, company: option.detail })}
                            </p>
                          </div>
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                      ))}
                    </ListBox>
                  </Select.Popover>
                  <Description>{t("ownerHint")}</Description>
                </Select>
              ) : (
                <Card variant="secondary">
                  <Card.Content className="space-y-1">
                    <p className="text-sm font-medium text-foreground">{t("ownerSelf", { name: owner?.label ?? "" })}</p>
                    <p className="text-sm text-muted">{t("ownerHint")}</p>
                  </Card.Content>
                </Card>
              )}
              {systemChoices.length > 0 && target.kind !== "self" ? <p className="text-sm text-muted">{tSystem("selfOnly")}</p> : null}
            </div>
          ),
        },
        {
          id: "servers",
          title: t("servers"),
          description: t("serversHint"),
          isValid: serversValid,
          content:
            servers === null ? (
              <SectionLoading rows={3} />
            ) : servers.length === 0 ? (
              <EmptyState icon={Blocks} title={t("noServersTitle")} description={t("noServers")} />
            ) : (
              <div className="space-y-3">
                {servers.map((server) => {
                  const access = chosen[server.serverId];
                  return (
                    <Card key={server.serverId} variant="secondary">
                      <Card.Content className="space-y-3">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <Checkbox
                            isSelected={access !== undefined}
                            onChange={(on) => toggle(server.serverId, on)}
                            isDisabled={pending}
                          >
                            <Checkbox.Content>
                              <Checkbox.Control>
                                <Checkbox.Indicator />
                              </Checkbox.Control>
                              <Label className="break-words">{server.name}</Label>
                            </Checkbox.Content>
                            {server.description ? <Description>{server.description}</Description> : null}
                          </Checkbox>
                          <Chip size="sm" variant="soft">
                            {t("ceiling", { level: tAccess("level", { access: server.level }), count: server.toolCount })}
                          </Chip>
                        </div>
                        {access !== undefined ? (
                          <AccessLevelField
                            value={access}
                            onChange={(next) => setChosen((current) => ({ ...current, [server.serverId]: next }))}
                            context="rule"
                            ceiling={server.level}
                            ceilingSource={t("ceilingSource")}
                            isDisabled={pending}
                          />
                        ) : null}
                      </Card.Content>
                    </Card>
                  );
                })}
              </div>
            ),
        },
        ...(offersKnowledge
          ? [
              {
                id: "knowledge",
                title: t("knowledge"),
                description: t("knowledgeHint"),
                optional: true,
                isValid: offersSystem || grantsAnything,
                content: (
                  <MultiPicker
                    label={t("knowledgeLabel")}
                    description={t("knowledgeFieldHint")}
                    placeholder={t("knowledgeSearch")}
                    searchLabel={t("knowledgeSearch")}
                    emptyLabel={t("knowledgeEmpty")}
                    items={knowledgeBases.map((base) => ({ id: base.id, label: base.name || base.id, detail: base.id }))}
                    selected={pickedBases}
                    onChange={setBases}
                    isDisabled={pending}
                  />
                ),
              },
            ]
          : []),
        ...(offersSystem
          ? [
              {
                id: "system",
                title: tSystem("step"),
                description: tSystem("stepHint", { path: MCP_SYSTEM_PATH }),
                optional: true,
                isValid: grantsAnything,
                content: (
                  <div className="space-y-3">
                    <p className="text-sm text-muted">{tSystem("capped")}</p>
                    <SystemPermissionsField
                      choices={systemChoices}
                      value={systemPermissions}
                      onChange={setSystemPermissions}
                      isDisabled={pending}
                    />
                  </div>
                ),
              },
            ]
          : []),
        {
          id: "limits",
          title: t("limits"),
          description: t("limitsHint"),
          optional: true,
          isValid: limitsValid,
          content: (
            <div className="space-y-4">
              <ExpiryField days={days} isDisabled={pending} onChange={setDays} />
              <IpAllowlistField value={ips} isDisabled={pending} onChange={setIps} />
            </div>
          ),
        },
      ]}
    />
  );
}
