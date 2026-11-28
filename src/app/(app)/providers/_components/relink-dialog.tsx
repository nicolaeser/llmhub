"use client";

import { useState, useTransition } from "react";
import { toast, type useOverlayState } from "@heroui/react";
import { RotateCcwKey } from "lucide-react";
import { useTranslations } from "next-intl";
import FormDialog from "@/components/console/form-dialog";
import SignInPanel from "@/components/providers/sign-in-panel";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isSignInKind } from "@/lib/gateway/upstreams/provider-kinds";
import { isActionFail } from "@/lib/http/action-result";
import type { ProviderView } from "@/types/providers";
import { relinkProviderAction } from "../_action";
import { SIGN_IN_ACTIONS } from "./provider-fields";

export default function RelinkDialog({
  state,
  provider,
  onRelinked,
}: {
  state: ReturnType<typeof useOverlayState>;
  provider: ProviderView | null;
  onRelinked: (provider: ProviderView, superseded: string[]) => void;
}) {
  const t = useTranslations("Subscriptions.relink");
  const showError = useErrorToast();
  const [credential, setCredential] = useState("");
  const [pending, start] = useTransition();
  const kind = provider && isSignInKind(provider.kind) ? provider.kind : null;
  const name = provider?.signIn?.account || provider?.name || "";

  function relink(close: () => void) {
    if (!provider || !credential) return;
    start(async () => {
      const result = await relinkProviderAction({ id: provider.id, signIn: credential });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onRelinked(result.provider, result.superseded);
      toast(t("done", { name }), { variant: "success" });
      close();
    });
  }

  return (
    <FormDialog
      state={state}
      title={t("title", { name })}
      description={t("description")}
      submitLabel={t("submit")}
      submitIcon={<RotateCcwKey size={16} aria-hidden />}
      pending={pending}
      isSubmitDisabled={!provider || !credential}
      onSubmit={relink}
    >
      {kind ? (
        <SignInPanel
          kind={kind}
          current={provider?.signIn ?? null}
          isDisabled={pending}
          actions={SIGN_IN_ACTIONS}
          hint={t("hint")}
          onSignedIn={(result) => setCredential(result.credential)}
        />
      ) : null}
    </FormDialog>
  );
}
