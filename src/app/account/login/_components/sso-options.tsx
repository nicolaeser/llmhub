"use client";

import { useState, useTransition } from "react";
import { Button, Form, Input, Label, Spinner, TextField, toast } from "@heroui/react";
import { Building2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { withReturnQuery } from "@/lib/auth/return-path";
import { isActionFail } from "@/lib/http/action-result";
import type { SsoProviderOption } from "@/types/identity-providers";
import { ssoDiscoveryAction } from "../_action";

function providerUrl(slug: string, returnParam: string | null): string {
  const query = new URLSearchParams(slug ? { provider: slug } : {}).toString();
  return withReturnQuery(query ? `/sso/login?${query}` : "/sso/login", returnParam);
}

export default function SsoOptions({
  providers,
  discovery,
  ssoEnabled,
  primary,
  email,
  standalone,
  isDisabled,
  returnParam,
}: {
  providers: SsoProviderOption[];
  discovery: boolean;
  ssoEnabled: boolean;
  primary: boolean;
  email: string;
  standalone: boolean;
  isDisabled: boolean;
  returnParam: string | null;
}) {
  const t = useTranslations("Auth.login");
  const [ownEmail, setOwnEmail] = useState("");
  const [pending, start] = useTransition();
  const busy = isDisabled || pending;
  const lookupEmail = standalone ? ownEmail : email;

  function discover() {
    if (!lookupEmail.trim()) {
      toast.danger(t("ssoLookup.emailFirst"));
      return;
    }
    start(async () => {
      const result = await ssoDiscoveryAction({ email: lookupEmail, return: returnParam ?? undefined });
      if (isActionFail(result)) {
        toast.danger(t("ssoLookup.failed", { code: result.error }));
        return;
      }
      window.location.assign(result.url);
    });
  }

  const lookupButton = discovery ? (
    <Button
      type={standalone ? "submit" : "button"}
      variant={primary ? "primary" : "secondary"}
      fullWidth
      size="lg"
      isPending={pending}
      isDisabled={busy}
      onPress={standalone ? undefined : discover}
    >
      {({ isPending }) => (
        <>
          {isPending ? <Spinner color="current" size="sm" /> : <Building2 size={16} aria-hidden />}
          {t("ssoLookup.continue")}
        </>
      )}
    </Button>
  ) : null;

  const providerButtons = providers.map((provider) => (
    <Button
      key={provider.slug}
      variant={primary && !discovery && providers.length === 1 ? "primary" : "secondary"}
      fullWidth
      size="lg"
      isDisabled={busy}
      onPress={() => window.location.assign(providerUrl(provider.slug, returnParam))}
    >
      {t("ssoWith", { provider: provider.name })}
    </Button>
  ));

  const fallback =
    ssoEnabled && !providers.length && !discovery ? (
      <Button
        variant={primary ? "primary" : "secondary"}
        fullWidth
        size="lg"
        isDisabled={busy}
        onPress={() => window.location.assign(providerUrl("", returnParam))}
      >
        {t("sso")}
      </Button>
    ) : null;

  return (
    <div className="space-y-3">
      {standalone && discovery ? (
        <Form
          validationBehavior="native"
          className="space-y-3"
          aria-label={t("ssoLookup.continue")}
          onSubmit={(event) => {
            event.preventDefault();
            discover();
          }}
        >
          <TextField fullWidth isRequired name="sso-email" type="email" value={ownEmail} onChange={setOwnEmail}>
            <Label>{t("ssoLookup.email")}</Label>
            <Input autoComplete="email" placeholder={t("emailPlaceholder")} />
          </TextField>
          {lookupButton}
        </Form>
      ) : (
        lookupButton
      )}
      {providerButtons}
      {fallback}
    </div>
  );
}
