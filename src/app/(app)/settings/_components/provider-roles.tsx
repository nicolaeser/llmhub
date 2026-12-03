"use client";

import { useEffect, useState, useTransition } from "react";
import { Alert, Button, Chip, Modal, Spinner, Table, toast, type useOverlayState } from "@heroui/react";
import { UsersRound } from "lucide-react";
import { useTranslations } from "next-intl";
import IconTile from "@/components/console/icon-tile";
import RowCard, { RowCards, TABLE_FROM_LG } from "@/components/console/row-cards";
import { roleTemplateKeys } from "@/lib/auth/permissions";
import { isActionFail } from "@/lib/http/action-result";
import type { RoleTemplateKey } from "@/types/auth";
import type { IdentityProviderView, SignInSettingsView } from "@/types/identity-providers";
import { checkOidcIssuerAction, setAppRolesModeAction, startAppRolesCheckAction } from "../_action";
import { SettingSwitch } from "./setting-fields";
import { useSignInError } from "./sign-in-errors";

type Detection = "offered" | "absent" | "checking" | "unknown";

const CHECK_STATUS = {
  admin: "success",
  no_admin: "warning",
  other_account: "warning",
  unavailable: "warning",
  failed: "danger",
} as const;

function modeState(on: boolean, detection: Detection) {
  if (on) return detection === "absent" ? "lost" : "on";
  return detection === "offered" ? "available" : detection;
}

function useDetection(issuer: string, active: boolean): Detection {
  const [detection, setDetection] = useState<{ issuer: string; value: Detection } | null>(null);
  useEffect(() => {
    if (!active) return;
    let current = true;
    checkOidcIssuerAction({ issuer }).then((result) => {
      if (!current) return;
      const value = isActionFail(result) || !result.ok ? "unknown" : result.appRoles ? "offered" : "absent";
      setDetection({ issuer, value });
    });
    return () => {
      current = false;
    };
  }, [issuer, active]);
  return detection?.issuer === issuer ? detection.value : "checking";
}

function ProviderRolesBody({
  provider,
  view,
  onSaved,
}: {
  provider: IdentityProviderView;
  view: SignInSettingsView;
  onSaved: (view: SignInSettingsView) => void;
}) {
  const t = useTranslations("Settings.signIn.providerRoles");
  const tRoles = useTranslations("Roles");
  const showError = useSignInError();
  const [pending, start] = useTransition();
  const detection = useDetection(provider.issuer, provider.ready);
  const name = provider.name;
  const on = provider.appRoles;
  const check = provider.appRolesCheck;
  const state = modeState(on, detection);
  const showRoles = on || detection === "offered";
  const rows = roleTemplateKeys.map((key) => ({ key, present: view.roles.some((role) => role.templateKey === key) }));

  function startCheck() {
    start(async () => {
      const result = await startAppRolesCheckAction({ id: provider.id });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      window.location.assign(result.url);
    });
  }

  function setMode(next: boolean) {
    start(async () => {
      const result = await setAppRolesModeAction({ id: provider.id, on: next });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onSaved(result);
      toast(t("toast", { on: next ? "true" : "false", provider: name }), { variant: "success" });
    });
  }

  function roleName(row: { key: RoleTemplateKey; present: boolean }) {
    if (!row.present) return <span className="text-warning">{t("missing")}</span>;
    return tRoles("templateName", { key: row.key });
  }

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          {detection === "checking" ? <Spinner size="sm" color="current" /> : null}
          <Chip size="sm" variant="soft" color={state === "on" ? "success" : state === "lost" ? "warning" : "default"}>
            {t("state", { state })}
          </Chip>
        </div>
        <p className="text-sm text-muted">{t("stateHint", { state, provider: name })}</p>
      </div>
      {view.canManage && showRoles ? (
        <div className="space-y-1">
          <SettingSwitch
            label={t("mode", { provider: name })}
            isSelected={on}
            onChange={setMode}
            isDisabled={pending || (!on && check?.result !== "admin")}
          />
          <p className="text-xs text-muted">{t("consequence", { provider: name })}</p>
        </div>
      ) : null}
      {view.canManage && state === "available" ? (
        <div className="space-y-3">
          {check ? (
            <Alert status={CHECK_STATUS[check.result]}>
              <Alert.Indicator />
              <Alert.Content className="min-w-0">
                <Alert.Title>{t("check.title", { result: check.result })}</Alert.Title>
                <Alert.Description className="break-words">
                  {t("check.body", { result: check.result, provider: name })}
                  {check.email ? ` ${t("check.as", { email: check.email })}` : null}
                </Alert.Description>
              </Alert.Content>
            </Alert>
          ) : (
            <p className="text-sm text-muted">{t("check.intro", { provider: name })}</p>
          )}
          <Button size="sm" variant="secondary" isPending={pending} onPress={startCheck}>
            {({ isPending }) => (
              <>
                {isPending ? <Spinner color="current" size="sm" /> : null}
                {t("check.start", { again: check ? "true" : "false" })}
              </>
            )}
          </Button>
        </div>
      ) : null}
      {showRoles ? (
        <>
          <RowCards label={t("title")}>
            {rows.map((row) => (
              <RowCard
                key={row.key}
                variant="secondary"
                title={<code className="font-mono text-sm">{row.key}</code>}
                details={[
                  { label: t("columns.role"), value: roleName(row) },
                  { label: t("columns.can"), value: tRoles("templateDescription", { key: row.key }), wide: true },
                ]}
              />
            ))}
          </RowCards>
          <Table className={TABLE_FROM_LG}>
            <Table.ScrollContainer>
              <Table.Content aria-label={t("title")}>
                <Table.Header>
                  <Table.Column isRowHeader>{t("columns.value")}</Table.Column>
                  <Table.Column>{t("columns.role")}</Table.Column>
                  <Table.Column>{t("columns.can")}</Table.Column>
                </Table.Header>
                <Table.Body>
                  {rows.map((row) => (
                    <Table.Row key={row.key} id={row.key}>
                      <Table.Cell>
                        <code className="font-mono text-sm">{row.key}</code>
                      </Table.Cell>
                      <Table.Cell>{roleName(row)}</Table.Cell>
                      <Table.Cell>
                        <span className="text-sm text-muted">{tRoles("templateDescription", { key: row.key })}</span>
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Content>
            </Table.ScrollContainer>
          </Table>
          <p className="text-sm text-muted">{t("footer")}</p>
        </>
      ) : null}
    </div>
  );
}

export default function ProviderRolesDialog({
  state,
  provider,
  view,
  onSaved,
}: {
  state: ReturnType<typeof useOverlayState>;
  provider: IdentityProviderView | null;
  view: SignInSettingsView;
  onSaved: (view: SignInSettingsView) => void;
}) {
  const t = useTranslations("Settings.signIn.providerRoles");
  const tCommon = useTranslations("Common");
  return (
    <Modal.Backdrop variant="blur" isOpen={state.isOpen} onOpenChange={state.setOpen}>
      <Modal.Container>
        <Modal.Dialog className="max-w-2xl">
          {({ close }) => (
            <>
              <Modal.Header className="flex-row items-start gap-3">
                <IconTile icon={UsersRound} />
                <div className="min-w-0 flex-1">
                  <Modal.Heading>{t("dialogTitle", { provider: provider?.name ?? "" })}</Modal.Heading>
                  <p className="text-sm text-muted">{t("subtitle")}</p>
                </div>
              </Modal.Header>
              <Modal.Body>{provider ? <ProviderRolesBody provider={provider} view={view} onSaved={onSaved} /> : null}</Modal.Body>
              <Modal.Footer>
                <Button variant="tertiary" onPress={close}>
                  {tCommon("close")}
                </Button>
              </Modal.Footer>
            </>
          )}
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
