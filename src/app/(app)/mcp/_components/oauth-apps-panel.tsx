"use client";

import { useState } from "react";
import { Alert, Button, Card, Chip, Description, Label, Spinner, Switch, toast } from "@heroui/react";
import { BadgeCheck, Ban, KeyRound, Plug } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import ConfirmDialog from "@/components/console/confirm-dialog";
import CopyButton from "@/components/console/copy-button";
import EmptyState from "@/components/console/empty-state";
import IconTile from "@/components/console/icon-tile";
import { LoadError } from "@/components/console/page-status";
import { CardSkeleton } from "@/components/console/skeletons";
import { useErrorToast } from "@/components/console/use-error-toast";
import GrantList from "@/components/oauth/grant-list";
import { useActionData } from "@/lib/hooks/use-action-data";
import { isActionFail } from "@/lib/http/action-result";
import type { ActionFail } from "@/types/actions";
import type { OAuthAdminView, OAuthClientView, OAuthGrantView } from "@/types/oauth";
import {
  loadOAuthAdminAction,
  revokeOAuthClientAction,
  revokeOAuthGrantAction,
  saveOAuthSettingsAction,
  setCompanyOAuthAppsAction,
} from "../_action";

export default function OAuthAppsPanel() {
  const page = useActionData(loadOAuthAdminAction);
  if (!page.data) {
    return page.error ? (
      <LoadError state={page} />
    ) : (
      <div aria-busy="true" className="space-y-5">
        <CardSkeleton lines={3} />
        <CardSkeleton lines={4} />
      </div>
    );
  }
  return <AppsView view={page.data} onChange={page.setData} />;
}

function AppsView({ view, onChange }: { view: OAuthAdminView; onChange: (view: OAuthAdminView) => void }) {
  const t = useTranslations("OAuthApps.admin");
  const tApps = useTranslations("OAuthApps");
  const showError = useErrorToast();
  const [busy, setBusy] = useState<string | null>(null);

  async function run(id: string, work: () => Promise<OAuthAdminView | ActionFail>, done?: string) {
    setBusy(id);
    const result = await work();
    setBusy(null);
    if (isActionFail(result)) {
      showError(result.error);
      return;
    }
    onChange(result);
    if (done) toast(done, { variant: "success" });
  }

  const settings = view.settings;

  return (
    <div className="space-y-5">
      {view.canManage ? (
        <Card className="gap-4">
          <Card.Header className="flex-row items-start gap-3">
            <IconTile icon={KeyRound} />
            <div className="min-w-0">
              <Card.Title>{t("serverTitle")}</Card.Title>
              <Card.Description>{t("serverDescription")}</Card.Description>
            </div>
          </Card.Header>
          <Card.Content className="gap-4">
            <Switch
              isSelected={settings.enabled}
              isDisabled={busy !== null}
              onChange={(enabled) => run("settings", () => saveOAuthSettingsAction({ ...settings, enabled }), t("saved"))}
            >
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
                <Label>{t("enabled")}</Label>
              </Switch.Content>
              <Description>{t("enabledHint")}</Description>
            </Switch>
            <Switch
              isSelected={settings.registration}
              isDisabled={busy !== null || !settings.enabled}
              onChange={(registration) => run("settings", () => saveOAuthSettingsAction({ ...settings, registration }), t("saved"))}
            >
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
                <Label>{t("registration")}</Label>
              </Switch.Content>
              <Description>{t("registrationHint")}</Description>
            </Switch>
            {settings.enabled ? (
              <Card variant="secondary" className="gap-2">
                <p className="text-xs text-muted">{t("discoveryHint")}</p>
                {view.discovery.resources.map((item) => (
                  <div key={item.resource} className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 text-sm break-all text-foreground">{item.url}</span>
                    <CopyButton text={item.url} label={t("copyUrl", { resource: item.resource })} />
                  </div>
                ))}
              </Card>
            ) : (
              <Alert status="warning">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Description>{t("disabledNotice")}</Alert.Description>
                </Alert.Content>
              </Alert>
            )}
          </Card.Content>
        </Card>
      ) : null}

      {view.companies.length ? (
        <Card className="gap-4">
          <Card.Header>
            <Card.Title>{t("companyTitle")}</Card.Title>
            <Card.Description>{t("companyDescription")}</Card.Description>
          </Card.Header>
          <Card.Content className="gap-3">
            {view.companies.map((company) => (
              <Switch
                key={company.id}
                isSelected={company.enabled}
                isDisabled={busy !== null}
                onChange={(enabled) => run(`org:${company.id}`, () => setCompanyOAuthAppsAction({ orgId: company.id, enabled }), t("saved"))}
              >
                <Switch.Content>
                  <Switch.Control>
                    <Switch.Thumb />
                  </Switch.Control>
                  <Label>{t("companySwitch", { company: company.alias })}</Label>
                </Switch.Content>
              </Switch>
            ))}
          </Card.Content>
        </Card>
      ) : null}

      {view.canManage ? (
        <Card className="gap-4">
          <Card.Header>
            <Card.Title>{t("clientsTitle")}</Card.Title>
            <Card.Description>{t("clientsDescription")}</Card.Description>
          </Card.Header>
          {view.clients.length ? (
            <ClientList
              clients={view.clients}
              busy={busy}
              onRevoke={(client) => run(`client:${client.id}`, () => revokeOAuthClientAction({ id: client.id }), t("clientRevoked"))}
            />
          ) : (
            <p className="text-sm text-muted">{t("clientsEmpty")}</p>
          )}
        </Card>
      ) : null}

      <Card className="gap-4">
        <Card.Header>
          <Card.Title>{t("grantsTitle")}</Card.Title>
          <Card.Description>{t("grantsDescription", { platform: String(view.platform) })}</Card.Description>
        </Card.Header>
        {view.grants.length ? (
          <GrantList
            grants={view.grants}
            showUser
            pendingId={busy?.startsWith("grant:") ? busy.slice(6) : null}
            onRevoke={(grant: OAuthGrantView) => run(`grant:${grant.id}`, () => revokeOAuthGrantAction({ id: grant.id }), tApps("revoked"))}
          />
        ) : (
          <EmptyState icon={Plug} title={t("grantsEmptyTitle")} description={t("grantsEmpty")} />
        )}
      </Card>
    </div>
  );
}

function ClientList({
  clients,
  busy,
  onRevoke,
}: {
  clients: OAuthClientView[];
  busy: string | null;
  onRevoke: (client: OAuthClientView) => void;
}) {
  const t = useTranslations("OAuthApps.admin");
  const tApps = useTranslations("OAuthApps");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  return (
    <ul className="divide-y divide-border">
      {clients.map((client) => {
        const name = client.name || client.host || tApps("unnamed");
        const pending = busy === `client:${client.id}`;
        return (
          <li key={client.id} className="flex flex-wrap items-start gap-3 py-3">
            <IconTile icon={client.kind === "metadata" ? BadgeCheck : Plug} tone={client.revoked ? "neutral" : client.kind === "metadata" ? "success" : "accent"} />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-sm font-medium break-words text-foreground">{name}</p>
              <p className="text-xs break-words text-muted">{client.host || client.redirectUris.join(", ")}</p>
              <p className="text-xs text-muted">
                {t("clientMeta", {
                  grants: client.grants,
                  created: format.dateTime(new Date(client.createdAt), { dateStyle: "medium" }),
                })}
              </p>
              <div className="flex flex-wrap gap-1 pt-1">
                <Chip size="sm" variant="soft" color={client.kind === "metadata" ? "success" : "default"}>
                  {tApps("clientKind", { kind: client.kind })}
                </Chip>
                {client.revoked ? (
                  <Chip size="sm" variant="soft" color="danger">
                    {t("revokedChip")}
                  </Chip>
                ) : null}
              </div>
            </div>
            {client.revoked ? null : (
              <ConfirmDialog
                title={t("clientRevokeTitle", { name })}
                description={t("clientRevokeDescription")}
                confirmLabel={t("clientRevoke")}
                cancelLabel={tCommon("cancel")}
                pending={pending}
                onConfirm={() => onRevoke(client)}
              >
                <Button isIconOnly size="sm" variant="ghost" aria-label={t("clientRevokeLabel", { name })} isDisabled={busy !== null}>
                  {pending ? <Spinner color="current" size="sm" /> : <Ban size={14} aria-hidden />}
                </Button>
              </ConfirmDialog>
            )}
          </li>
        );
      })}
    </ul>
  );
}
