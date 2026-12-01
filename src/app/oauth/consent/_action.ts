"use server";

import { runAction } from "@/lib/http/action-result";
import { approveConsent, denyConsent } from "@/lib/oauth/authorize";

export async function approveConsentAction(...args: Parameters<typeof approveConsent>) {
  return runAction(() => approveConsent(...args));
}

export async function denyConsentAction(...args: Parameters<typeof denyConsent>) {
  return runAction(() => denyConsent(...args));
}
