"use client";

import { useEffect, useState } from "react";
import { Button, Chip, Spinner } from "@heroui/react";
import { useFormatter, useTranslations } from "next-intl";
import { useLiveDiagnostics } from "@/lib/hooks/use-live";
import { testLiveUpdates, type LiveTestResult } from "@/lib/updates/live-client";
import { Fact } from "../../_components/updater-panel";
import { SettingSection } from "./setting-fields";

const CONNECTION_COLOR = { connecting: "default", open: "success", lost: "danger", unsupported: "warning" } as const;

export default function LiveUpdateTest({ canReadUsage }: { canReadUsage: boolean }) {
  const t = useTranslations("Settings.general.live");
  const format = useFormatter();
  const live = useLiveDiagnostics();
  const [status, setStatus] = useState<LiveTestResult | "running" | null>(null);
  const running = status === "running";
  const polling = live.lastVersionPollAt !== null && (live.link === "lost" || live.link === "unsupported");
  const timestamp = (at: number | null) => at === null ? "—" : format.dateTime(at, "dateTime");

  useEffect(() => {
    if (running) return testLiveUpdates(canReadUsage, setStatus);
  }, [running, canReadUsage]);

  return (
    <SettingSection title={t("title")} subtitle={t("subtitle")}>
      <ul className="divide-y divide-border tabular-nums">
        <Fact label={t("connection")}>
          <Chip size="sm" variant="soft" color={CONNECTION_COLOR[live.link]}>
            {t("state", { link: live.link })}
          </Chip>
        </Fact>
        {canReadUsage ? <Fact label={t("usage")}>{timestamp(live.lastUsageAt)}</Fact> : null}
        <Fact label={t("heartbeat")}>{timestamp(live.lastHeartbeatAt)}</Fact>
        <Fact label={t("delay")}>
          {live.heartbeatDelayMs === null ? "—" : t("milliseconds", { ms: live.heartbeatDelayMs })}
        </Fact>
        <Fact label={t("disconnects")}>{format.number(live.disconnects, "integer")}</Fact>
        {live.lastDisconnectAt !== null ? <Fact label={t("lastDisconnect")}>{timestamp(live.lastDisconnectAt)}</Fact> : null}
        <Fact label={t("polling")}>
          <Chip size="sm" variant="soft" color={polling ? "warning" : "default"}>
            {t("pollingState", { active: String(polling) })}
          </Chip>
        </Fact>
        {polling ? <Fact label={t("lastPoll")}>{timestamp(live.lastVersionPollAt)}</Fact> : null}
        {canReadUsage ? <Fact label={t("overviewPoll")}>{timestamp(live.lastOverviewPollAt)}</Fact> : null}
      </ul>
      <p className="text-xs text-muted">{t("hint")}</p>
      <Button
        variant="secondary"
        className="self-start"
        isDisabled={live.link === "unsupported"}
        isPending={running}
        onPress={() => setStatus("running")}
      >
        {({ isPending }) => (
          <>
            {isPending ? <Spinner color="current" size="sm" /> : null}
            {t("test")}
          </>
        )}
      </Button>
      <p role="status" className="text-sm text-muted">{status && t("result", { status })}</p>
    </SettingSection>
  );
}
