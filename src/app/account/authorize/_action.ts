"use server";

import { runAction } from "@/lib/http/action-result";
import { approveConsent, denyConsent, loadConsent, loadConsentServers } from "@/lib/oauth/consent";

export async function loadConsentAction(requestId: unknown) {
  return runAction(() => loadConsent(requestId));
}

export async function loadConsentServersAction(input: unknown) {
  return runAction(() => loadConsentServers(input));
}

export async function approveConsentAction(input: unknown) {
  return runAction(() => approveConsent(input));
}

export async function denyConsentAction(requestId: unknown) {
  return runAction(() => denyConsent(requestId));
}
