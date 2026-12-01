"use client";

import { useRef, useState, useTransition } from "react";
import { Alert, Button, Card, Description, Input, Label, Spinner, TextField, toast, type useOverlayState } from "@heroui/react";
import { KeyRound } from "lucide-react";
import { useTranslations } from "next-intl";
import StepDialog from "@/components/console/step-dialog";
import {
  emailDomains,
  entraV2Issuer,
  issuerHasPlaceholder,
  issuerHost,
  OIDC_PRESETS,
  OIDC_PROVIDER_IDS,
  providerSlug,
  suggestedIssuer,
} from "@/lib/auth/oidc-presets";
import { isActionFail } from "@/lib/http/action-result";
import { IDENTITY_PROVIDER_SLUG } from "@/schemas/settings";
import type { OidcProviderId } from "@/types/auth";
import type { IdentityProviderView, SignInSettingsView } from "@/types/identity-providers";
import type { IssuerCheck } from "@/types/settings";
import { checkOidcIssuerAction, createIdentityProviderAction, updateIdentityProviderAction } from "../_action";
import OptionSelect from "./option-select";
import RoleMappings, { type MappingRow } from "./role-mappings";
import { SettingSwitch, SettingText } from "./setting-fields";
import { useSignInError } from "./sign-in-errors";

const PLATFORM = "platform";
const NONE = "none";

type Draft = {
  name: string;
  slug: string;
  slugTouched: boolean;
  preset: OidcProviderId;
  issuer: string;
  clientId: string;
  clientSecret: string;
  clearSecret: boolean;
  scopes: string;
  groupsClaim: string;
  rows: MappingRow[];
  defaultRoleId: string;
  defaultOrgId: string;
  orgId: string;
  domains: string;
  showOnLogin: boolean;
  enabled: boolean;
  ssoOnly: boolean;
  roleFieldsTouched: boolean;
};

function draftOf(provider: IdentityProviderView | null): Draft {
  const preset = provider?.preset ?? "generic";
  return {
    name: provider?.name ?? "",
    slug: provider?.slug ?? "",
    slugTouched: Boolean(provider),
    preset,
    issuer: provider?.issuer ?? "",
    clientId: provider?.clientId ?? "",
    clientSecret: "",
    clearSecret: false,
    scopes: provider?.scopes ?? OIDC_PRESETS[preset].scopes,
    groupsClaim: provider?.groupsClaim ?? OIDC_PRESETS[preset].groupsClaim,
    rows: (provider?.roleMappings ?? []).map((mapping, index) => ({ ...mapping, key: `saved-${index}` })),
    defaultRoleId: provider?.defaultRoleId ?? "",
    defaultOrgId: provider?.defaultOrgId ?? "",
    orgId: provider?.orgId ?? "",
    domains: (provider?.domains ?? []).join(", "),
    showOnLogin: provider?.showOnLogin ?? true,
    enabled: provider?.enabled ?? true,
    ssoOnly: provider?.ssoOnly ?? false,
    roleFieldsTouched: false,
  };
}

function checkState(check: IssuerCheck) {
  if (check.ok) return check.supported ? "ok" : "unsupported";
  if (check.reason === "issuer_mismatch" && check.issuer && entraV2Issuer(check.issuer)) return "entra_v1";
  return check.reason;
}

function checkSuggestion(check: IssuerCheck) {
  if (check.ok) return check.usesTenantId ? check.issuer : null;
  return check.reason === "issuer_mismatch" && check.issuer ? suggestedIssuer(check.issuer) : null;
}

function secretState(provider: IdentityProviderView | null, draft: Draft, envSecretSet: boolean) {
  if (draft.clientSecret) return "entered";
  if (provider?.secretSource === "stored" && !draft.clearSecret) return "stored";
  return !draft.orgId && envSecretSet ? "environment" : "missing";
}

export default function IdentityProviderDialog({
  state,
  view,
  provider,
  onSaved,
}: {
  state: ReturnType<typeof useOverlayState>;
  view: SignInSettingsView;
  provider: IdentityProviderView | null;
  onSaved: (view: SignInSettingsView) => void;
}) {
  const t = useTranslations("Settings.signIn");
  const tRoles = useTranslations("Roles");
  const showError = useSignInError();
  const [draft, setDraft] = useState<Draft>(() => draftOf(provider));
  const [check, setCheck] = useState<IssuerCheck | null>(null);
  const [pending, start] = useTransition();
  const [checking, startCheck] = useTransition();
  const ticket = useRef(0);
  const update = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));
  const touchRoles = (patch: Partial<Draft>) => update({ ...patch, roleFieldsTouched: true });
  const preset = OIDC_PRESETS[draft.preset];
  const company = view.orgs.find((org) => org.id === draft.orgId);
  const domains = emailDomains(draft.domains);
  const secret = secretState(provider, draft, view.envSecretSet);
  const used = new Set([...draft.rows.map((row) => row.role_id), draft.defaultRoleId]);
  const roles = view.roles
    .filter((role) => role.assignable || used.has(role.id))
    .map((role) => ({ id: role.id, label: role.templateKey ? tRoles("templateName", { key: role.templateKey }) : (role.name ?? role.id) }));
  const suggestion = check ? checkSuggestion(check) : null;
  const connectionValid =
    Boolean(draft.name.trim()) &&
    IDENTITY_PROVIDER_SLUG.test(draft.slug) &&
    URL.canParse(draft.issuer) &&
    !issuerHasPlaceholder(draft.issuer) &&
    Boolean(draft.clientId.trim()) &&
    secret !== "missing";

  function detect(issuer: string) {
    const run = ++ticket.current;
    startCheck(async () => {
      const result = await checkOidcIssuerAction({ issuer });
      if (run !== ticket.current) return;
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      setCheck(result);
    });
  }

  function changeName(name: string) {
    update({ name, ...(draft.slugTouched ? {} : { slug: providerSlug(name) }) });
  }

  function changeIssuer(issuer: string) {
    ticket.current += 1;
    setCheck(null);
    update({ issuer });
  }

  function pickPreset(next: OidcProviderId) {
    const target = OIDC_PRESETS[next];
    const fixed = target.issuer && !issuerHasPlaceholder(target.issuer) ? target.issuer : "";
    const kept = draft.issuer === preset.issuer ? "" : draft.issuer;
    changeIssuer(fixed || kept);
    update({ preset: next, issuer: fixed || kept, scopes: target.scopes, groupsClaim: target.groupsClaim });
  }

  function submit(close: () => void) {
    start(async () => {
      const input = {
        name: draft.name,
        slug: draft.slug,
        preset: draft.preset,
        issuer: draft.issuer,
        client_id: draft.clientId,
        client_secret: draft.clientSecret,
        clear_client_secret: draft.clearSecret,
        scopes: draft.scopes,
        groups_claim: draft.groupsClaim,
        role_mappings: draft.rows.map(({ group, role_id }) => ({ group, role_id })),
        default_role_id: draft.defaultRoleId,
        default_org_id: draft.orgId ? "" : draft.defaultOrgId,
        org_id: draft.orgId,
        domains,
        show_on_login: draft.showOnLogin,
        enabled: draft.enabled,
        sso_only: draft.ssoOnly,
        role_fields_touched: draft.roleFieldsTouched,
      };
      const result = provider
        ? await updateIdentityProviderAction({ ...input, id: provider.id })
        : await createIdentityProviderAction(input);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onSaved(result);
      toast(t("dialog.saved", { created: provider ? "false" : "true", name: draft.name }), { variant: "success" });
      close();
    });
  }

  const connection = (
    <div className="space-y-4">
      <OptionSelect
        label={t("sso.provider")}
        value={draft.preset}
        options={OIDC_PROVIDER_IDS.map((id) => ({ id, label: t("presets.name", { id }), description: t("presets.note", { id }) }))}
        onChange={pickPreset}
        isDisabled={pending}
        description={t("presets.note", { id: draft.preset })}
      />
      <div className="grid gap-4 md:grid-cols-2 md:items-start">
        <SettingText
          label={t("dialog.name")}
          value={draft.name}
          onChange={changeName}
          isDisabled={pending}
          placeholder={issuerHost(draft.issuer) || t("sso.displayNamePlaceholder")}
          hint={t("dialog.nameHint")}
        />
        <SettingText
          label={t("dialog.slug")}
          value={draft.slug}
          onChange={(slug) => update({ slug: slug.toLowerCase(), slugTouched: true })}
          isDisabled={pending}
          placeholder="acme"
          hint={t("dialog.slugHint", { slug: draft.slug || "acme" })}
        />
      </div>
      <div className="space-y-2">
        <SettingText
          label={t("sso.issuer")}
          value={draft.issuer}
          onChange={changeIssuer}
          isDisabled={pending}
          placeholder={preset.issuer || "https://login.example.com/realms/acme"}
          hint={t("sso.issuerHint")}
        />
        <Button
          size="sm"
          variant="secondary"
          isPending={checking}
          isDisabled={!URL.canParse(draft.issuer) || issuerHasPlaceholder(draft.issuer)}
          onPress={() => detect(draft.issuer)}
        >
          {({ isPending }) => (
            <>
              {isPending ? <Spinner color="current" size="sm" /> : null}
              {t("sso.check")}
            </>
          )}
        </Button>
      </div>
      {check ? (
        <Alert status={check.ok ? (check.supported ? "success" : "warning") : "danger"}>
          <Alert.Indicator />
          <Alert.Content className="min-w-0">
            <Alert.Title>{t("check.title", { state: checkState(check) })}</Alert.Title>
            <Alert.Description className="break-words">
              {check.ok
                ? t("check.found", { issuer: check.issuer, method: check.tokenAuth, algorithms: check.algorithms.join(", ") || "RS256" })
                : t("check.failed", {
                    reason: checkState(check),
                    status: check.status ?? 0,
                    issuer: check.issuer ?? "",
                    suggestion: suggestion ?? "",
                  })}
              {check.ok && check.usesTenantId ? ` ${t("check.tenantId", { issuer: check.issuer })}` : null}
            </Alert.Description>
          </Alert.Content>
          {suggestion ? (
            <Button size="sm" variant="secondary" isDisabled={pending || checking} onPress={() => changeIssuer(suggestion)}>
              {t("check.useIssuer")}
            </Button>
          ) : null}
        </Alert>
      ) : null}
      {preset.docs ? (
        <a href={preset.docs} target="_blank" rel="noreferrer noopener" className="text-sm font-medium text-accent">
          {t("presets.docs", { id: draft.preset })}
        </a>
      ) : null}
      <div className="grid gap-4 md:grid-cols-2 md:items-start">
        <SettingText
          label={t("sso.clientId")}
          value={draft.clientId}
          onChange={(clientId) => update({ clientId })}
          isDisabled={pending}
        />
        <TextField
          fullWidth
          type="password"
          autoComplete="off"
          value={draft.clientSecret}
          onChange={(clientSecret) => update({ clientSecret })}
          isDisabled={pending}
        >
          <Label>{t("dialog.secret")}</Label>
          <Input placeholder={secret === "stored" ? t("dialog.secretKeep") : ""} />
          <Description>{t("dialog.secretState", { state: secret })}</Description>
        </TextField>
      </div>
      {provider?.secretSource === "stored" && !draft.clientSecret ? (
        <SettingSwitch
          label={t("dialog.clearSecret")}
          isSelected={draft.clearSecret}
          onChange={(clearSecret) => update({ clearSecret })}
          isDisabled={pending}
          hint={t("dialog.clearSecretHint", { company: draft.orgId ? "true" : "false" })}
        />
      ) : null}
      <SettingText
        label={t("sso.scopes")}
        value={draft.scopes}
        onChange={(scopes) => update({ scopes })}
        isDisabled={pending}
        hint={t("sso.scopesHint")}
      />
    </div>
  );

  const binding = (
    <div className="space-y-4">
      <OptionSelect
        label={t("dialog.company")}
        value={draft.orgId || PLATFORM}
        options={[
          { id: PLATFORM, label: t("dialog.platform"), description: t("dialog.platformHint") },
          ...view.orgs.map((org) => ({ id: org.id, label: org.alias, description: t("dialog.companyOption") })),
        ]}
        onChange={(id) => update({ orgId: id === PLATFORM ? "" : id })}
        isDisabled={pending}
        description={t("dialog.companyHint", { bound: draft.orgId ? "true" : "false", company: company?.alias ?? "" })}
      />
      {company ? (
        <Card variant="secondary">
          <Card.Header className="flex-row items-start gap-3">
            <KeyRound size={16} aria-hidden className="mt-0.5 shrink-0 text-accent" />
            <div className="min-w-0 space-y-1">
              <Card.Title className="break-words">{t("dialog.bindingTitle", { company: company.alias })}</Card.Title>
              <Card.Description className="break-words">{t("dialog.bindingBody", { company: company.alias })}</Card.Description>
            </div>
          </Card.Header>
        </Card>
      ) : (
        <OptionSelect
          label={t("accounts.defaultCompany")}
          value={draft.defaultOrgId || NONE}
          options={[{ id: NONE, label: t("accounts.platform") }, ...view.orgs.map((org) => ({ id: org.id, label: org.alias }))]}
          onChange={(id) => update({ defaultOrgId: id === NONE ? "" : id })}
          isDisabled={pending}
          description={t("accounts.defaultCompanyHint")}
        />
      )}
      <TextField fullWidth value={draft.domains} onChange={(value) => update({ domains: value })} isDisabled={pending}>
        <Label>{t("dialog.domains")}</Label>
        <Input placeholder="example.com, example.org" />
        <Description>{t("dialog.domainsHint")}</Description>
      </TextField>
      {company && !domains.length ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content className="min-w-0">
            <Alert.Title>{t("dialog.noDomainsTitle")}</Alert.Title>
            <Alert.Description className="break-words">{t("dialog.noDomainsBody", { company: company.alias })}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      <SettingSwitch
        label={t("dialog.showOnLogin")}
        isSelected={draft.showOnLogin}
        onChange={(showOnLogin) => update({ showOnLogin })}
        isDisabled={pending}
        hint={t("dialog.showOnLoginHint", { name: draft.name || t("dialog.thisProvider") })}
      />
    </div>
  );

  const rolesStep = (
    <div className="space-y-4">
      <OptionSelect
        label={t("accounts.defaultRole")}
        value={draft.defaultRoleId || NONE}
        options={[{ id: NONE, label: t("accounts.noDefault", { appRoles: provider?.appRoles ? "true" : "false" }) }, ...roles]}
        onChange={(id) => touchRoles({ defaultRoleId: id === NONE ? "" : id })}
        isDisabled={pending}
        description={t("accounts.defaultRoleHint", { appRoles: provider?.appRoles ? "true" : "false" })}
      />
      <SettingText
        label={t("mapping.claim")}
        value={draft.groupsClaim}
        onChange={(groupsClaim) => touchRoles({ groupsClaim })}
        isDisabled={pending}
        placeholder={preset.groupsClaim || "groups"}
        hint={t("mapping.claimHint")}
      />
      <p className="text-sm text-muted">{t("mapping.subtitle")}</p>
      <RoleMappings
        rows={draft.rows}
        roles={roles}
        appRoles={provider?.appRoles ?? false}
        canEdit
        isDisabled={pending}
        onChange={(rows) => touchRoles({ rows })}
      />
    </div>
  );

  const policy = (
    <div className="space-y-4">
      <SettingSwitch
        label={t("dialog.enabled")}
        isSelected={draft.enabled}
        onChange={(enabled) => update({ enabled })}
        isDisabled={pending}
        hint={t("dialog.enabledHint")}
      />
      <SettingSwitch
        label={t("ssoOnly.enabled")}
        isSelected={draft.ssoOnly}
        onChange={(ssoOnly) => update({ ssoOnly })}
        isDisabled={pending}
        hint={t("dialog.ssoOnlyHint", { bound: draft.orgId ? "true" : "false", company: company?.alias ?? "" })}
      />
      {draft.ssoOnly && !draft.enabled ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content className="min-w-0">
            <Alert.Description>{t("dialog.ssoOnlyDisabled")}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
    </div>
  );

  return (
    <StepDialog
      state={state}
      icon={KeyRound}
      title={t("dialog.title", { created: provider ? "false" : "true", name: provider?.name ?? "" })}
      description={t("dialog.description")}
      pending={pending}
      submitLabel={t("dialog.submit", { created: provider ? "false" : "true" })}
      onSubmit={submit}
      steps={[
        {
          id: "connection",
          title: t("dialog.steps.connection"),
          description: t("dialog.stepHints.connection"),
          isValid: connectionValid,
          content: connection,
        },
        { id: "company", title: t("dialog.steps.company"), description: t("dialog.stepHints.company"), content: binding },
        { id: "roles", title: t("dialog.steps.roles"), description: t("dialog.stepHints.roles"), optional: true, content: rolesStep },
        { id: "policy", title: t("dialog.steps.policy"), description: t("dialog.stepHints.policy"), optional: true, content: policy },
      ]}
    />
  );
}
