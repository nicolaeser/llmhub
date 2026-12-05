"use client";

import { useState, useTransition } from "react";
import Image from "next/image";
import { Alert, Button, buttonVariants, Card, Skeleton, Spinner, toast } from "@heroui/react";
import { Smartphone } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useSecurityError } from "@/components/security/use-security-error";
import { useClock } from "@/lib/hooks/use-clock";
import { isActionFail } from "@/lib/http/action-result";
import type { MobileAppEntry } from "@/types/app-api";
import type { SecurityOverview, SessionView } from "@/types/security";
import { revokeSessionAction } from "../_action";

export default function MobileAppCard({
  entry,
  sessions,
  onChange,
}: {
  entry: MobileAppEntry | null;
  sessions: SessionView[];
  onChange: (overview: SecurityOverview) => void;
}) {
  const t = useTranslations("Account.mobileApp");
  const format = useFormatter();
  const now = useClock(30_000);
  const errorText = useSecurityError();
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [, startRevoke] = useTransition();
  const appSessions = sessions.filter((session) => session.kind === "app");

  function revoke(id: string) {
    setRevokingId(id);
    startRevoke(async () => {
      const result = await revokeSessionAction({ id });
      setRevokingId(null);
      if (isActionFail(result)) {
        toast.danger(errorText(result.error));
        return;
      }
      onChange(result);
      toast(t("revoked"), { variant: "success" });
    });
  }

  return (
    <div className="grid items-start gap-5 xl:grid-cols-2">
      <Card className="gap-4">
        <Card.Header>
          <Card.Title>{t("title")}</Card.Title>
          <Card.Description>{t("description")}</Card.Description>
        </Card.Header>
        {entry && !entry.enabled ? (
          <Alert status="warning">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>{t("disabled")}</Alert.Description>
            </Alert.Content>
          </Alert>
        ) : null}
        {entry ? (
          <div className="flex min-w-0 flex-col gap-5 sm:flex-row sm:items-start">
            <Image
              src={entry.qrDataUrl}
              alt={t("qrAlt")}
              width={240}
              height={240}
              unoptimized
              className="size-48 shrink-0 self-center rounded-xl border border-border bg-white sm:size-52 sm:self-start"
            />
            <div className="flex min-w-0 flex-1 flex-col gap-4">
              <ol className="flex list-decimal flex-col gap-2 ps-5 text-sm text-muted">
                <li>{t("stepInstall")}</li>
                <li>{t("stepAdd")}</li>
                <li>{t("stepSignIn")}</li>
              </ol>
              <a href={entry.link} className={buttonVariants({ variant: "secondary" })}>
                <Smartphone size={16} aria-hidden />
                {t("open")}
              </a>
              <p className="text-xs text-muted">{t("signInHint")}</p>
            </div>
          </div>
        ) : (
          <div aria-busy="true" className="flex flex-col gap-3">
            <Skeleton className="size-48 rounded-xl" />
            <Skeleton className="h-4 w-3/4 rounded-lg" />
          </div>
        )}
      </Card>
      <Card className="gap-4">
        <Card.Header>
          <Card.Title>{t("sessionsTitle")}</Card.Title>
          <Card.Description>{t("sessionsDescription")}</Card.Description>
        </Card.Header>
        {appSessions.length === 0 ? (
          <p className="text-sm text-muted">{t("noSessions")}</p>
        ) : (
          <ul className="divide-y divide-border">
            {appSessions.map((session) => (
              <li key={session.id} className="flex flex-wrap items-center gap-3 py-3">
                <Smartphone size={16} aria-hidden className="text-muted" />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium break-words">{session.deviceName ?? t("unnamed")}</p>
                  <p className="text-xs text-muted break-words">
                    {t("meta", {
                      platform: session.platform ?? "other",
                      version: session.appVersion ?? "",
                      active: format.relativeTime(new Date(session.lastActive), now),
                      created: format.dateTime(new Date(session.createdAt), { dateStyle: "medium" }),
                    })}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  isPending={revokingId === session.id}
                  isDisabled={revokingId !== null && revokingId !== session.id}
                  onPress={() => revoke(session.id)}
                >
                  {({ isPending }) => (
                    <>
                      {isPending ? <Spinner color="current" size="sm" /> : null}
                      {t("revoke")}
                    </>
                  )}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
