import { useEffect, useState } from "react";
import { isActionFail, settleAction } from "@/lib/http/action-result";
import type { BackupsView } from "@/types/backup";
import { loadBackupsAction } from "../_action";

const POLL_MS = 3_000;
const START_LIMIT_MS = 60_000;

function settledSince(view: BackupsView, requestedAt: number): boolean {
  const last = Math.max(Date.parse(view.lastSuccess?.finishedAt ?? "") || 0, Date.parse(view.lastFailure?.at ?? "") || 0);
  return last >= requestedAt || Date.now() - requestedAt > START_LIMIT_MS;
}

export function useBackupProgress(view: BackupsView | null, onUpdate: (view: BackupsView) => void) {
  const [requestedAt, setRequestedAt] = useState<number | null>(null);
  const active = Boolean(view?.running) || requestedAt !== null;

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(async () => {
      const next = await settleAction(loadBackupsAction);
      if (isActionFail(next)) return;
      if (!next.running && requestedAt !== null && !settledSince(next, requestedAt)) return;
      if (!next.running) setRequestedAt(null);
      onUpdate(next);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [active, requestedAt, onUpdate]);

  return { active, started: () => setRequestedAt(Date.now()) };
}
