"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { Alert, Button, buttonVariants, Card, Spinner } from "@heroui/react";
import { Smartphone } from "lucide-react";
import { useTranslations } from "next-intl";
import AccountShell from "@/app/account/_components/account-shell";
import { isActionFail } from "@/lib/http/action-result";
import type { AppConfirmation, AppReturnResult } from "@/types/app-api";
import { approveAppAction, denyAppAction } from "../_action";

type Shown = Exclude<AppConfirmation, { kind: "redirect" }>;

export default function AppConfirmCard({ confirmation }: { confirmation: Shown }) {
  const t = useTranslations("AppConnect");
  const [result, setResult] = useState<AppReturnResult | null>(
    confirmation.kind === "return" ? confirmation.result : null,
  );
  const [failed, setFailed] = useState(false);
  const [pending, start] = useTransition();
  const navigated = useRef(false);

  useEffect(() => {
    if (!result || navigated.current) return;
    navigated.current = true;
    window.location.assign(result.url);
  }, [result]);

  function decide(approve: boolean) {
    start(async () => {
      const outcome = await (approve ? approveAppAction() : denyAppAction());
      if (isActionFail(outcome) || !outcome) {
        setFailed(true);
        return;
      }
      setResult(outcome);
    });
  }

  const heading = (key: string) =>
    t.rich(key, {
      lead: (chunks) => chunks,
      accent: (chunks) => <span className="text-muted">{chunks}</span>,
    });

  if (result) {
    return (
      <AccountShell
        title={heading(result.error ? "returnDeniedHeading" : "returnHeading")}
        subtitle={t("returnSubtitle")}
      >
        <div className="space-y-5">
          <Alert status={result.error ? "default" : "success"}>
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>{t(result.error ? "returnDenied" : "returnDone")}</Alert.Description>
            </Alert.Content>
          </Alert>
          <a href={result.url} className={buttonVariants({ fullWidth: true })}>
            {t("returnButton")}
          </a>
        </div>
      </AccountShell>
    );
  }

  if (confirmation.kind === "problem" || failed) {
    const problem = failed ? "expired" : confirmation.kind === "problem" ? confirmation.problem : "expired";
    return (
      <AccountShell title={heading("problemHeading")} subtitle={t(`problem.${problem}`)}>
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{t("problemHint")}</Alert.Description>
          </Alert.Content>
        </Alert>
      </AccountShell>
    );
  }

  if (confirmation.kind !== "confirm") return null;
  return (
    <AccountShell title={heading("heading")} subtitle={t("subtitle")}>
      <div className="space-y-5">
        <Card variant="secondary">
          <Card.Header>
            <Card.Title>{confirmation.account.username}</Card.Title>
            <Card.Description className="break-words">{confirmation.account.email}</Card.Description>
          </Card.Header>
        </Card>
        <div className="flex items-start gap-3">
          <Smartphone size={16} className="mt-0.5 shrink-0 text-muted" aria-hidden />
          <div className="min-w-0 text-sm">
            <p className="break-words text-foreground">{confirmation.device.name}</p>
            <p className="text-muted">{t("platform", { platform: confirmation.device.platform })}</p>
          </div>
        </div>
        <p className="text-sm text-muted">{t("explanation")}</p>
        <div className="flex flex-col gap-3">
          <Button fullWidth isPending={pending} onPress={() => decide(true)}>
            {({ isPending }) => (
              <>
                {isPending ? <Spinner size="sm" color="current" /> : null}
                {t("connect")}
              </>
            )}
          </Button>
          <Button fullWidth variant="secondary" isDisabled={pending} onPress={() => decide(false)}>
            {t("cancel")}
          </Button>
        </div>
      </div>
    </AccountShell>
  );
}
