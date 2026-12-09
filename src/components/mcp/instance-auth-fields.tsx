"use client";

import { Description, Input, Label, ListBox, Select, TextField } from "@heroui/react";
import { useTranslations } from "next-intl";
import { MCP_AUTH_TYPES, MCP_STATIC_AUTH_TYPES, authNameValid, authUsesName, installedAuthName } from "@/schemas/mcp";
import type { McpAuthType } from "@/types/mcp";

export type InstanceAuth = { authType: McpAuthType; authHeader: string; secret: string };

export function instanceAuthReady(
  value: InstanceAuth,
  server: { authType: string; authHeader: string },
  keepsSecret: boolean,
  enabled: boolean,
): boolean {
  const name = value.authHeader.trim() || installedAuthName(value.authType, "", server);
  if (!authNameValid(value.authType, name)) return false;
  const usesSecret = value.authType !== "none" && value.authType !== "oauth";
  return !(enabled && usesSecret && !value.secret.trim() && !keepsSecret);
}

export default function InstanceAuthFields({
  value,
  onChange,
  server,
  oauthOffered,
  keepsSecret,
  isDisabled,
}: {
  value: InstanceAuth;
  onChange: (patch: Partial<InstanceAuth>) => void;
  server: { authType: string; authHeader: string };
  oauthOffered: boolean;
  keepsSecret: boolean;
  isDisabled: boolean;
}) {
  const t = useTranslations("Mcp");
  const types = oauthOffered ? MCP_AUTH_TYPES : MCP_STATIC_AUTH_TYPES;
  const { authType } = value;
  const defaultName = installedAuthName(authType, "", server);
  const usesSecret = authType !== "none" && authType !== "oauth";

  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <Select
          fullWidth
          selectedKey={authType}
          onSelectionChange={(key) => {
            const next = types.find((item) => item === String(key));
            if (next) onChange({ authType: next });
          }}
          isDisabled={isDisabled}
        >
          <Label>{t("install.authType")}</Label>
          <Select.Trigger>
            <Select.Value />
            <Select.Indicator />
          </Select.Trigger>
          <Select.Popover>
            <ListBox aria-label={t("install.authType")}>
              {types.map((item) => (
                <ListBox.Item key={item} id={item} textValue={t("instances.authOption", { type: item })}>
                  {t("instances.authOption", { type: item })}
                  <ListBox.ItemIndicator />
                </ListBox.Item>
              ))}
            </ListBox>
          </Select.Popover>
        </Select>
        {authUsesName(authType) ? (
          <TextField
            fullWidth
            isRequired={!defaultName}
            value={value.authHeader}
            onChange={(authHeader) => onChange({ authHeader })}
            isInvalid={value.authHeader.trim() !== "" && !authNameValid(authType, value.authHeader.trim())}
            isDisabled={isDisabled}
          >
            <Label>{t("form.authName", { type: authType })}</Label>
            <Input autoComplete="off" spellCheck={false} placeholder={defaultName || t("form.authNamePlaceholder", { type: authType })} />
            {defaultName ? <Description>{t("instances.nameDefault", { name: defaultName })}</Description> : null}
          </TextField>
        ) : null}
      </div>
      {usesSecret ? (
        <TextField fullWidth value={value.secret} onChange={(secret) => onChange({ secret })} isDisabled={isDisabled} isRequired={!keepsSecret}>
          <Label>{t("install.secret", { type: authType })}</Label>
          <Input type="password" autoComplete="off" placeholder={keepsSecret ? t("instances.secretKeep") : ""} />
          <Description>{keepsSecret ? t("instances.secretKeep") : t("install.secretHint")}</Description>
        </TextField>
      ) : null}
    </>
  );
}
