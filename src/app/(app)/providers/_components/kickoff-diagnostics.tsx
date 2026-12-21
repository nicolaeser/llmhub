"use client";

import { useState } from "react";
import { Button, Skeleton, Spinner } from "@heroui/react";
import { Play, RefreshCw } from "lucide-react";
import { useTranslations } from "next-intl";
import { LoadError } from "@/components/console/page-status";
import { useErrorToast } from "@/components/console/use-error-toast";
import { useActionData } from "@/lib/hooks/use-action-data";
import { isActionFail, settleAction } from "@/lib/http/action-result";
import { loadKickoffDiagnosticsAction, testWindowKickoffAction } from "../_action";
import { useResetTime } from "./use-reset-time";

export default function KickoffDiagnostics({ id, canManage }: { id: string; canManage: boolean }) {
  const t = useTranslations("Subscriptions.kickoff.diagnostics");
  const reset = useResetTime();
  const showError = useErrorToast();
  const state = useActionData(() => loadKickoffDiagnosticsAction(id));
  const { data, pending, reload, setData } = state;
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<"sent" | "failed" | "skipped" | null>(null);

  async function test() {
    if (!data?.canTest || testing) return;
    const { model, lastAttempt } = data;
    setTesting(true);
    setResult(null);
    const response = await settleAction(() => testWindowKickoffAction({ id, model, lastAttempt }));
    setTesting(false);
    if (isActionFail(response)) {
      showError(response.error);
      return;
    }
    setData(response.view);
    setResult(response.result);
  }

  return (
    <section className="space-y-3" aria-label={t("title")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t("title")}</h3>
        <Button
          size="sm"
          variant="ghost"
          isIconOnly
          isPending={pending}
          isDisabled={testing}
          aria-label={t("refresh")}
          onPress={() => {
            setResult(null);
            reload();
          }}
        >
          {({ isPending }) => (isPending ? <Spinner color="current" size="sm" /> : <RefreshCw size={14} aria-hidden />)}
        </Button>
      </div>
      <LoadError state={state} />
      {!data && pending ? <Skeleton className="h-4 w-2/3 rounded-lg" /> : null}
      {data ? (
        <>
          <p className="text-sm">{t("reason", { reason: data.reason })}</p>
          <dl className="grid grid-cols-1 gap-x-4 gap-y-3 text-sm sm:grid-cols-2">
            <div className="min-w-0">
              <dt className="text-xs text-muted">{t("model")}</dt>
              <dd className="break-words">{data.model || "—"}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">{t("next")}</dt>
              <dd>{data.reason === "due" ? t("due") : data.nextAt ? reset.date(data.nextAt, true) : "—"}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">{t("attempt")}</dt>
              <dd>{data.lastAttempt ? reset.date(data.lastAttempt, true) : "—"}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">{t("success")}</dt>
              <dd>{data.lastSuccess ? reset.date(data.lastSuccess, true) : "—"}</dd>
            </div>
          </dl>
          {canManage && data.model && data.reason !== "shared" ? (
            <div className="flex flex-wrap items-center gap-3">
              <Button size="sm" variant="secondary" isDisabled={pending || !data.canTest} isPending={testing} onPress={test}>
                {({ isPending }) => (
                  <>
                    {isPending ? <Spinner color="current" size="sm" /> : <Play size={14} aria-hidden />}
                    {t("test")}
                  </>
                )}
              </Button>
              <p className="min-w-0 flex-1 basis-48 text-xs text-muted">{t("hint")}</p>
            </div>
          ) : null}
          {result ? (
            <p role="status" className="text-sm">
              {t("result", { result })}
            </p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
