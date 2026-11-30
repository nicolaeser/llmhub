import "server-only";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";

const NUDGE_GAP_MS = 30_000;

const nudgedAt = new Map<string, number>();

export function nudgeConnectLink(linkId: string, now = Date.now()): void {
  if (now - (nudgedAt.get(linkId) ?? -Infinity) < NUDGE_GAP_MS) return;
  nudgedAt.set(linkId, now);
  void import("@/lib/connect/link-sync")
    .then(({ syncConnectLink }) => syncConnectLink(linkId, "gateway"))
    .catch((err: unknown) => {
      logger.warn("connect.link_nudge_failed", { link: linkId, ...errorFields(err) });
    });
}
