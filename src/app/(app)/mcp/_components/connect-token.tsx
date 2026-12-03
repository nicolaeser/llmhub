"use client";

import { useState, useTransition } from "react";
import { Alert, Button, Card, Description, Input, InputGroup, Label, Separator, Spinner, TextField } from "@heroui/react";
import { KeyRound, Plus } from "lucide-react";
import { useTranslations } from "next-intl";
import CopyButton from "@/components/console/copy-button";
import IconTile from "@/components/console/icon-tile";
import { SectionLoading } from "@/components/console/page-status";
import { useErrorToast } from "@/components/console/use-error-toast";
import { TOKEN_PLACEHOLDER } from "./mcp-guides";
import { useActionData } from "@/lib/hooks/use-action-data";
import { isActionFail } from "@/lib/http/action-result";
import type { Permission } from "@/types/auth";
import { createMcpTokenAction, loadMcpTokensAction, loadMcpTokenServersAction } from "../_action";
import { defaultTokenName, tokenPrefix, TOKEN_NAME_MAX, type ConnectTarget } from "./connect-target";

const QUICK_TOKEN_DAYS = 90;

export type ConnectToken = { secret: string; name: string; created: boolean };

type Grant = { serverIds: string[]; knowledgeStoreIds: string[]; systemPermissions: Permission[] };

const SELF = { kind: "self" } as const;

function hasGrant(grant: Grant): boolean {
  return grant.serverIds.length + grant.knowledgeStoreIds.length + grant.systemPermissions.length > 0;
}

function CreateForm({
  target,
  grant,
  defaultName,
  onCreated,
}: {
  target: ConnectTarget;
  grant: Grant | null;
  defaultName: string;
  onCreated: (token: ConnectToken) => void;
}) {
  const t = useTranslations("Mcp.connect.token");
  const showError = useErrorToast();
  const [name, setName] = useState(defaultName);
  const [pending, startCreate] = useTransition();

  if (!grant) return <SectionLoading shape="details" rows={1} />;
  if (!hasGrant(grant)) {
    return (
      <Alert status="warning">
        <Alert.Indicator />
        <Alert.Content>
          <Alert.Description>{t("noAccess", { kind: target.kind })}</Alert.Description>
        </Alert.Content>
      </Alert>
    );
  }

  function create() {
    const trimmed = name.trim();
    if (!trimmed || !grant) return;
    startCreate(async () => {
      const result = await createMcpTokenAction({
        name: trimmed,
        target: SELF,
        servers: grant.serverIds.map((serverId) => ({ serverId, access: "inherit" })),
        knowledgeStoreIds: grant.knowledgeStoreIds,
        systemPermissions: grant.systemPermissions,
        days: QUICK_TOKEN_DAYS,
        allowedIps: [],
      });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onCreated({ secret: result.secret, name: result.token.name, created: true });
    });
  }

  return (
    <div className="flex flex-wrap items-start gap-2">
      <TextField fullWidth value={name} onChange={setName} maxLength={TOKEN_NAME_MAX} isDisabled={pending} className="min-w-0 flex-1 basis-56">
        <Label>{t("name")}</Label>
        <Input />
        <Description>{t("createHint", { kind: target.kind, count: grant.knowledgeStoreIds.length })}</Description>
      </TextField>
      <Button className="sm:mt-6" isPending={pending} isDisabled={!name.trim()} onPress={create}>
        {({ isPending }) => (
          <>
            {isPending ? <Spinner color="current" size="sm" /> : <Plus size={16} aria-hidden />}
            {t("create")}
          </>
        )}
      </Button>
    </div>
  );
}

function ServerCreate({ serverId, ...props }: { serverId: string } & Omit<Parameters<typeof CreateForm>[0], "grant">) {
  const reach = useActionData(() => loadMcpTokenServersAction(SELF));
  const grant = reach.data
    ? { serverIds: reach.data.some((server) => server.serverId === serverId) ? [serverId] : [], knowledgeStoreIds: [], systemPermissions: [] }
    : reach.error
      ? { serverIds: [], knowledgeStoreIds: [], systemPermissions: [] }
      : null;
  return <CreateForm {...props} grant={grant} />;
}

function SystemCreate(props: Omit<Parameters<typeof CreateForm>[0], "grant">) {
  const page = useActionData(loadMcpTokensAction);
  const readOnly = page.data?.systemChoices.filter((choice) => !choice.write).map((choice) => choice.permission) ?? [];
  const grant = page.data || page.error ? { serverIds: [], knowledgeStoreIds: [], systemPermissions: readOnly } : null;
  return <CreateForm {...props} grant={grant} />;
}

function PasteForm({ onUse }: { onUse: (secret: string) => void }) {
  const t = useTranslations("Mcp.connect.token");
  const [value, setValue] = useState("");
  const secret = value.trim();
  return (
    <div className="flex flex-wrap items-end gap-2">
      <TextField fullWidth value={value} onChange={setValue} className="min-w-0 flex-1 basis-56">
        <Label>{t("pasteLabel")}</Label>
        <InputGroup fullWidth>
          <InputGroup.Prefix>
            <KeyRound size={16} aria-hidden />
          </InputGroup.Prefix>
          <InputGroup.Input type="password" autoComplete="off" spellCheck={false} placeholder={TOKEN_PLACEHOLDER} />
        </InputGroup>
      </TextField>
      <Button variant="secondary" isDisabled={!secret} onPress={() => onUse(secret)}>
        {t("use")}
      </Button>
    </div>
  );
}

function TokenCard({ token, onChange }: { token: ConnectToken; onChange: () => void }) {
  const t = useTranslations("Mcp.connect.token");
  return (
    <Card variant="secondary" className="gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <IconTile icon={KeyRound} tone="success" size="sm" />
        <div className="min-w-0 flex-1 basis-40">
          <p className="text-sm font-medium break-words text-foreground">
            {token.created ? t("created", { name: token.name }) : t("pasted")}
          </p>
          <code className="font-mono text-xs break-all text-muted">{tokenPrefix(token.secret)}</code>
        </div>
        <div className="flex items-center gap-1">
          {token.created ? <CopyButton text={token.secret} label={t("copy")} variant="secondary" showLabel /> : null}
          <Button size="sm" variant="ghost" onPress={onChange}>
            {t("change")}
          </Button>
        </div>
      </div>
      {token.created ? <p className="text-xs text-warning">{t("once")}</p> : null}
    </Card>
  );
}

export default function ConnectTokenPanel({
  target,
  title,
  toolName,
  canIssue,
  knowledgeStoreIds,
  token,
  onToken,
}: {
  target: ConnectTarget;
  title: string;
  toolName: string;
  canIssue: boolean;
  knowledgeStoreIds: string[] | null;
  token: ConnectToken | null;
  onToken: (token: ConnectToken | null) => void;
}) {
  const t = useTranslations("Mcp.connect.token");
  if (token) return <TokenCard token={token} onChange={() => onToken(null)} />;
  const create = { target, defaultName: defaultTokenName(toolName, title), onCreated: onToken };

  return (
    <Card variant="secondary" className="gap-4">
      {canIssue ? (
        <>
          {target.kind === "server" ? <ServerCreate serverId={target.serverId} {...create} /> : null}
          {target.kind === "system" ? <SystemCreate {...create} /> : null}
          {target.kind === "kb" ? (
            <CreateForm
              {...create}
              grant={knowledgeStoreIds ? { serverIds: [], knowledgeStoreIds, systemPermissions: [] } : null}
            />
          ) : null}
          <div className="flex items-center gap-3">
            <Separator className="flex-1" />
            <span className="text-xs text-muted">{t("paste")}</span>
            <Separator className="flex-1" />
          </div>
        </>
      ) : (
        <p className="text-sm text-muted">{t("cannotCreate")}</p>
      )}
      <PasteForm onUse={(secret) => onToken({ secret, name: "", created: false })} />
    </Card>
  );
}
