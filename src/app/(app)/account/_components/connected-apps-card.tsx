"use client";

import { useState } from "react";
import { Card, toast } from "@heroui/react";
import { Plug } from "lucide-react";
import { useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import { useErrorToast } from "@/components/console/use-error-toast";
import GrantList from "@/components/oauth/grant-list";
import { isActionFail } from "@/lib/http/action-result";
import type { OAuthGrantView } from "@/types/oauth";
import { revokeConnectedAppAction } from "../_action";

export default function ConnectedAppsCard({
  grants,
  onChange,
}: {
  grants: OAuthGrantView[];
  onChange: (grants: OAuthGrantView[]) => void;
}) {
  const t = useTranslations("OAuthApps.account");
  const tApps = useTranslations("OAuthApps");
  const showError = useErrorToast();
  const [pendingId, setPendingId] = useState<string | null>(null);

  async function revoke(grant: OAuthGrantView) {
    setPendingId(grant.id);
    const result = await revokeConnectedAppAction({ id: grant.id });
    setPendingId(null);
    if (isActionFail(result)) {
      showError(result.error);
      return;
    }
    onChange(result.grants);
    toast(tApps("revoked"), { variant: "success" });
  }

  return (
    <Card className="gap-4">
      <Card.Header>
        <Card.Title>{t("title")}</Card.Title>
        <Card.Description>{t("description")}</Card.Description>
      </Card.Header>
      {grants.length ? (
        <GrantList grants={grants} showUser={false} pendingId={pendingId} onRevoke={revoke} />
      ) : (
        <EmptyState icon={Plug} title={t("emptyTitle")} description={t("empty")} />
      )}
    </Card>
  );
}
