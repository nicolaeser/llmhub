"use client";

import { Alert } from "@heroui/react";
import { useTranslations } from "next-intl";
import type { BackupSecretView } from "@/types/backup";

export default function BackupSecretNotice({ secret }: { secret: BackupSecretView }) {
  const t = useTranslations("Settings.backups.secret");
  if (!secret.previous) return null;
  const status = secret.unreadable ? "warning" : secret.removable ? "success" : "accent";
  return (
    <Alert status={status}>
      <Alert.Indicator />
      <Alert.Content className="min-w-0">
        <Alert.Title>{t("title", { removable: secret.removable ? "true" : "false" })}</Alert.Title>
        <Alert.Description>
          <span className="block">{t("stored", { done: secret.reencrypted ? "true" : "false" })}</span>
          {secret.unreadable ? <span className="block">{t("unreadable", { count: secret.unreadable })}</span> : null}
          {secret.backupsWithPrevious && secret.neededUntil ? (
            <span className="block">{t("backups", { count: secret.backupsWithPrevious, until: new Date(secret.neededUntil) })}</span>
          ) : null}
          {secret.removable ? <span className="block">{t("remove")}</span> : null}
        </Alert.Description>
      </Alert.Content>
    </Alert>
  );
}
