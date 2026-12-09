import "server-only";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { getEnterprise } from "@/lib/settings/enterprise";
import { checkForUpdate } from "@/lib/updates/update-check";
import { readUpdaterRows } from "@/lib/updates/updater-store";
import { clampText, loadDetectionState, storeDetectionState } from "@/lib/notifications/detection";
import { publishNotifications } from "@/lib/notifications/publish";
import type { NotificationAudience, NotificationDraft } from "@/types/notifications";

const AUDIENCE: NotificationAudience = {
  kind: "permission",
  permission: PERMISSIONS.SETTINGS_READ,
  orgId: null,
  platformOnly: true,
};

const TARGET = { kind: "updates" as const, id: "" };

export async function notifyUpdateState(): Promise<number> {
  const drafts: NotificationDraft[] = [];
  const enterprise = await getEnterprise();
  const status = await checkForUpdate(enterprise.update_check !== false);
  if (status.available && status.latest) {
    const version = clampText(status.latest, 40);
    drafts.push({
      type: "update_available",
      params: { version },
      target: TARGET,
      audience: AUDIENCE,
      dedupeKey: `update_available:${version}`,
    });
  }
  const { state: previous, first } = await loadDetectionState("notify_updates");
  const next = { ...previous };
  const updater = (await readUpdaterRows()).status;
  const result = updater?.lastResult ?? null;
  if (result?.action === "update") {
    next.result = result.at;
    const outcome = result.outcome;
    const finished = outcome === "updated";
    const failed = outcome === "failed" || outcome === "rolled_back";
    if (!first && previous.result !== result.at && (finished || failed)) {
      const version = clampText(updater?.version ?? "", 40);
      drafts.push({
        type: finished ? "update_finished" : "update_failed",
        params: finished ? { version } : {},
        target: TARGET,
        audience: AUDIENCE,
        dedupeKey: `update_result:${result.at}`,
      });
    }
  }
  const written = drafts.length ? await publishNotifications(drafts) : 0;
  await storeDetectionState("notify_updates", previous, next);
  return written;
}
