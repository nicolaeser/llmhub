"use client";

import { useState, useTransition } from "react";
import { Button, Disclosure, Form, Input, Label, Spinner, TextField, toast } from "@heroui/react";
import { KeyRound } from "lucide-react";
import { useTranslations } from "next-intl";
import { Link } from "@/i18n/routing";
import { withReturnQuery } from "@/lib/auth/return-path";
import { isActionFail } from "@/lib/http/action-result";
import { useSecurityError } from "@/components/security/use-security-error";
import {
  PasskeyCancelledError,
  passkeyAssertion,
  usePasskeySupport,
} from "@/components/security/webauthn";
import type { SsoProviderOption } from "@/types/identity-providers";
import type { LoginResult } from "@/types/security";
import SsoOptions from "./sso-options";
import {
  passwordSignInAction,
  passwordlessOptionsAction,
  verifyPasswordlessAction,
} from "../_action";

export default function PasswordStep({
  ssoEnabled,
  ssoOnly,
  ssoProvider,
  ssoProviders,
  ssoDiscovery,
  passkeysEnabled,
  passwordResetEnabled,
  returnParam,
  onResult,
}: {
  ssoEnabled: boolean;
  ssoOnly: boolean;
  ssoProvider: string;
  ssoProviders: SsoProviderOption[];
  ssoDiscovery: boolean;
  passkeysEnabled: boolean;
  passwordResetEnabled: boolean;
  returnParam: string | null;
  onResult: (result: LoginResult) => void;
}) {
  const t = useTranslations("Auth.login");
  const errorText = useSecurityError();
  const browserPasskeys = usePasskeySupport();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [pending, start] = useTransition();
  const [passkeyPending, startPasskey] = useTransition();
  const busy = pending || passkeyPending;
  const failure = (code: string) =>
    code === "SSO_REQUIRED" ? t("ssoRequired", { provider: ssoProvider || t("toasts.yourProvider") }) : errorText(code);

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    start(async () => {
      const result = await passwordSignInAction({ email, password });
      if (isActionFail(result)) {
        toast.danger(failure(result.error));
        return;
      }
      setPassword("");
      onResult(result);
    });
  }

  function signInWithPasskey() {
    startPasskey(async () => {
      const options = await passwordlessOptionsAction();
      if (isActionFail(options)) {
        toast.danger(failure(options.error));
        return;
      }
      try {
        const response = await passkeyAssertion(options);
        const result = await verifyPasswordlessAction({ response });
        if (isActionFail(result)) {
          toast.danger(failure(result.error));
          return;
        }
        onResult(result);
      } catch (error) {
        if (error instanceof PasskeyCancelledError) return;
        toast.danger(errorText("PASSKEY_VERIFICATION_FAILED"));
      }
    });
  }

  const passwordForm = (
    <Form
      validationBehavior="native"
      onSubmit={handleSubmit}
      className="space-y-5"
      aria-label={t("signIn")}
    >
      <TextField fullWidth isRequired name="email" type="email" value={email} onChange={setEmail}>
        <Label>{t("email")}</Label>
        <Input
          autoComplete="username webauthn"
          placeholder={t("emailPlaceholder")}
        />
      </TextField>
      <div className="space-y-1">
        <TextField fullWidth
          isRequired
          name="password"
          type="password"
          value={password}
          onChange={setPassword}
        >
          <Label>{t("password")}</Label>
          <Input
            autoComplete="current-password"
            placeholder={t("passwordPlaceholder")}
          />
        </TextField>
        {passwordResetEnabled ? (
          <div className="flex justify-end">
            <Link
              href={withReturnQuery("/account/forgot-password", returnParam)}
              className="mt-1 text-xs text-muted hover:text-accent"
            >
              {t("forgotPassword")}
            </Link>
          </div>
        ) : null}
      </div>
      <Button
        type="submit"
        fullWidth
        size="lg"
        isPending={pending}
        isDisabled={busy}
      >
        {({ isPending }) => (
          <>
            {isPending ? <Spinner color="current" size="sm" /> : null}
            {t("signIn")}
          </>
        )}
      </Button>
    </Form>
  );

  const ssoOptions = (
    <SsoOptions
      providers={ssoProviders}
      discovery={ssoDiscovery}
      ssoEnabled={ssoEnabled}
      primary={ssoOnly}
      email={email}
      standalone={ssoOnly}
      isDisabled={busy}
      returnParam={returnParam}
    />
  );

  const passkeyButton =
    passkeysEnabled && browserPasskeys ? (
      <Button
        variant="secondary"
        fullWidth
        size="lg"
        isPending={passkeyPending}
        isDisabled={busy}
        onPress={signInWithPasskey}
      >
        {({ isPending }) => (
          <>
            {isPending ? (
              <Spinner color="current" size="sm" />
            ) : (
              <KeyRound size={16} aria-hidden />
            )}
            {t("passkey")}
          </>
        )}
      </Button>
    ) : null;

  if (ssoOnly) {
    return (
      <div className="space-y-5">
        <p className="text-sm text-muted">{t("ssoOnlyHint")}</p>
        {ssoOptions}
        <Disclosure>
          <Disclosure.Heading>
            <Disclosure.Trigger className="flex w-full items-center justify-between gap-2 text-sm text-muted">
              {t("emergencySignIn")}
              <Disclosure.Indicator />
            </Disclosure.Trigger>
          </Disclosure.Heading>
          <Disclosure.Content>
            <Disclosure.Body className="space-y-3 pt-4">
              {passwordForm}
              {passkeyButton}
            </Disclosure.Body>
          </Disclosure.Content>
        </Disclosure>
      </div>
    );
  }

  return (
    <>
      {passwordForm}
      {passkeyButton || ssoEnabled ? (
        <div className="mt-5 space-y-3">
          <p className="text-center text-xs uppercase tracking-widest text-muted">
            {t("or")}
          </p>
          {passkeyButton}
          {ssoEnabled ? ssoOptions : null}
        </div>
      ) : null}
    </>
  );
}
