import "server-only";
import { requireInteractiveSession } from "@/lib/auth/guards";
import { loadUpdateStatus } from "@/lib/updates/update-check";
import { liveAccess } from "@/lib/updates/live-stream";
import { updaterSnapshot } from "@/lib/updates/updater-store";
import { livePayload } from "@/lib/updates/updater-view";

export async function loadUpdateOverview() {
  const session = await requireInteractiveSession();
  const [status, snapshot] = await Promise.all([loadUpdateStatus(), updaterSnapshot()]);
  return { status, ...livePayload(snapshot, liveAccess(session.permissions)) };
}
