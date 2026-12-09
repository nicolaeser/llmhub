import "server-only";
import QRCode from "qrcode";
import { requireInteractiveSession } from "@/lib/auth/guards";
import { env } from "@/lib/env";
import { appAccessEnabled } from "@/lib/settings/mobile-app";
import type { MobileAppEntry } from "@/types/app-api";

export function addInstanceLink(appUrl: string = env.NEXT_PUBLIC_APP_URL): string {
  const url = new URL(appUrl);
  const base = url.pathname.replace(/\/+$/, "");
  const link = new URL("llmhub://add-instance");
  link.searchParams.set("url", `${url.origin}${base}`);
  link.searchParams.set("name", url.host);
  return link.toString();
}

export async function loadMobileAppEntry(): Promise<MobileAppEntry> {
  await requireInteractiveSession();
  const link = addInstanceLink();
  const qrDataUrl = await QRCode.toDataURL(link, { errorCorrectionLevel: "M", margin: 2, width: 240 });
  return { link, qrDataUrl, enabled: await appAccessEnabled() };
}
