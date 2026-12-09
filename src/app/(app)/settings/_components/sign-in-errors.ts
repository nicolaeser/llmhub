import { useCallback } from "react";
import { toast } from "@heroui/react";
import { useTranslations } from "next-intl";
import { useErrorToast } from "@/components/console/use-error-toast";

const SIGN_IN_ERRORS = new Set([
  "DOMAIN_TAKEN",
  "SLUG_TAKEN",
  "CLIENT_SECRET_REQUIRED",
  "SSO_NOT_READY",
]);

export function useSignInError() {
  const t = useTranslations("Settings.signIn");
  const showError = useErrorToast();
  return useCallback(
    (code: string) => {
      if (SIGN_IN_ERRORS.has(code)) toast.danger(t("errors", { code }));
      else showError(code);
    },
    [t, showError],
  );
}
