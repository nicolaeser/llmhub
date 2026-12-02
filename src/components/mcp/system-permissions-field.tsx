"use client";

import { Button, Card, Checkbox, Chip, Fieldset } from "@heroui/react";
import { ShieldCheck } from "lucide-react";
import { useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import { PERMISSION_KEYS } from "@/components/security/permission-keys";
import { SYSTEM_MCP_AREAS } from "@/lib/mcp/system/permissions";
import type { Permission } from "@/types/auth";
import type { SystemPermissionChoice } from "@/types/mcp";

export default function SystemPermissionsField({
  choices,
  value,
  onChange,
  isDisabled = false,
}: {
  choices: SystemPermissionChoice[];
  value: Permission[];
  onChange: (next: Permission[]) => void;
  isDisabled?: boolean;
}) {
  const t = useTranslations("Mcp.system");
  const tRoles = useTranslations("Roles");
  const selected = new Set(value);

  if (!choices.length) {
    return <EmptyState icon={ShieldCheck} title={t("noChoicesTitle")} description={t("noChoices")} />;
  }

  function toggle(permission: Permission, on: boolean) {
    onChange(on ? [...value.filter((item) => item !== permission), permission] : value.filter((item) => item !== permission));
  }

  function toggleArea(permissions: Permission[], all: boolean) {
    onChange(all ? value.filter((item) => !permissions.includes(item)) : [...new Set([...value, ...permissions])]);
  }

  return (
    <div className="space-y-3">
      {SYSTEM_MCP_AREAS.map((area) => {
        const options = choices.filter((choice) => choice.area === area);
        if (!options.length) return null;
        const permissions = options.map((choice) => choice.permission);
        const count = permissions.filter((permission) => selected.has(permission)).length;
        const all = count === permissions.length;
        return (
          <Card key={area} variant="secondary">
            <Card.Header className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <Card.Title>{t("area", { area })}</Card.Title>
                <Card.Description>{t("areaHint", { area })}</Card.Description>
              </div>
              <Button size="sm" variant="ghost" isDisabled={isDisabled} onPress={() => toggleArea(permissions, all)}>
                {t("selectArea", { all: all ? "yes" : "no" })}
              </Button>
            </Card.Header>
            <Card.Content>
              <Fieldset className="gap-0">
                <Fieldset.Legend className="sr-only">{t("area", { area })}</Fieldset.Legend>
                <div className="grid gap-x-4 gap-y-3 md:grid-cols-2">
                  {options.map((choice) => (
                    <div key={choice.permission} className="flex min-w-0 items-start justify-between gap-3">
                      <Checkbox
                        isSelected={selected.has(choice.permission)}
                        isDisabled={isDisabled}
                        onChange={(on) => toggle(choice.permission, on)}
                      >
                        <Checkbox.Content>
                          <Checkbox.Control>
                            <Checkbox.Indicator />
                          </Checkbox.Control>
                          <span className="min-w-0">
                            <span className="block text-sm">{tRoles(`permissions.${PERMISSION_KEYS[choice.permission]}.label`)}</span>
                            <span className="block text-xs text-muted">{t(`unlocks.${PERMISSION_KEYS[choice.permission]}`)}</span>
                          </span>
                        </Checkbox.Content>
                      </Checkbox>
                      <Chip size="sm" variant="soft" color={choice.write ? "warning" : "default"}>
                        {t("mode", { write: choice.write ? "yes" : "no" })}
                      </Chip>
                    </div>
                  ))}
                </div>
              </Fieldset>
            </Card.Content>
          </Card>
        );
      })}
    </div>
  );
}
