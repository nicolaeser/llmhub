"use client";

import { Fragment } from "react";
import { Button, Checkbox, Chip, Disclosure, Fieldset, Separator } from "@heroui/react";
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
  const areas = SYSTEM_MCP_AREAS.map((area) => ({ area, options: choices.filter((choice) => choice.area === area) })).filter(
    (group) => group.options.length > 0,
  );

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
    <div className="space-y-2">
      <p className="text-xs text-muted">{t("capped")}</p>
      <div>
        {areas.map(({ area, options }, index) => {
          const permissions = options.map((choice) => choice.permission);
          const count = permissions.filter((permission) => selected.has(permission)).length;
          const all = count === permissions.length;
          return (
            <Fragment key={area}>
              {index ? <Separator /> : null}
              <Disclosure>
                <Disclosure.Heading>
                  <Disclosure.Trigger className="flex w-full items-center gap-3 py-2.5 text-left">
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm text-foreground">{t("area", { area })}</span>
                      <span className="block text-xs text-muted">{t("areaHint", { area })}</span>
                    </span>
                    <Chip size="sm" variant="soft" color={count ? "accent" : "default"} className="tabular-nums">
                      {t("areaCount", { count, total: permissions.length })}
                    </Chip>
                    <Disclosure.Indicator />
                  </Disclosure.Trigger>
                </Disclosure.Heading>
                <Disclosure.Content>
                  <Disclosure.Body className="space-y-3 pb-3 pl-1">
                    <Fieldset className="gap-0">
                      <Fieldset.Legend className="sr-only">{t("area", { area })}</Fieldset.Legend>
                      <div className="space-y-3">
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
                            {choice.write ? (
                              <Chip size="sm" variant="soft" color="warning" className="shrink-0">
                                {t("mode", { write: "yes" })}
                              </Chip>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    </Fieldset>
                    <Button size="sm" variant="ghost" isDisabled={isDisabled} onPress={() => toggleArea(permissions, all)}>
                      {t("selectArea", { all: all ? "yes" : "no" })}
                    </Button>
                  </Disclosure.Body>
                </Disclosure.Content>
              </Disclosure>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}
