"use client";

import { Alert, buttonVariants } from "@heroui/react";
import { useTranslations } from "next-intl";
import AccountShell from "@/app/account/_components/account-shell";
import FormSkeleton from "@/app/account/_components/form-skeleton";
import { Link } from "@/i18n/routing";
import { useActionData } from "@/lib/hooks/use-action-data";
import { useSearchParam } from "@/lib/hooks/use-search-param";
import { actionFail } from "@/lib/http/action-result";
import { loadConsentAction } from "./_action";
import ConsentForm from "./_components/consent-form";

const PAGE_ERRORS = new Set([
  "client_unknown",
  "client_metadata",
  "redirect_uri",
  "request_invalid",
  "request_expired",
  "resource_missing",
  "rate_limited",
]);

export default function AuthorizePage() {
  const t = useTranslations("OAuth");
  const tError = useTranslations("Error");
  const requestId = useSearchParam("request");
  const reason = useSearchParam("error");
  const consent = useActionData(async () => {
    const id = new URLSearchParams(window.location.search).get("request");
    return id ? loadConsentAction(id) : actionFail("OAUTH_REQUEST_EXPIRED");
  });

  const failure =
    reason !== undefined && reason !== null
      ? PAGE_ERRORS.has(reason)
        ? reason
        : "other"
      : requestId === null || consent.error === "OAUTH_REQUEST_EXPIRED"
        ? "request_expired"
        : null;

  if (failure) {
    return (
      <AccountShell
        title={t.rich("error.heading", {
          lead: (chunks) => chunks,
          accent: (chunks) => <span className="text-muted">{chunks}</span>,
        })}
        subtitle={t("error.subtitle")}
      >
        <div className="space-y-5">
          <Alert status="danger">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>{t("error.reason", { reason: failure })}</Alert.Description>
            </Alert.Content>
          </Alert>
          <Link href="/" className={buttonVariants({ variant: "secondary", fullWidth: true })}>
            {t("error.home")}
          </Link>
        </div>
      </AccountShell>
    );
  }

  if (!consent.data) {
    return (
      <AccountShell title={consent.error ? t("error.subtitle") : undefined}>
        {consent.error ? (
          <Alert status="danger">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>{tError("code", { code: consent.error })}</Alert.Description>
            </Alert.Content>
          </Alert>
        ) : (
          <FormSkeleton fields={3} />
        )}
      </AccountShell>
    );
  }

  const view = consent.data;
  const client = view.client.name || t("consent.unnamed");
  return (
    <AccountShell
      title={t.rich("consent.heading", {
        client,
        lead: (chunks) => chunks,
        accent: (chunks) => <span className="text-muted break-words">{chunks}</span>,
      })}
      subtitle={t("consent.subtitle", { client })}
    >
      <ConsentForm view={view} />
    </AccountShell>
  );
}
