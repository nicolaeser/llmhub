"use server";

import { approveAppConfirmation, denyAppConfirmation } from "@/lib/app-api/authorization";
import { runAction } from "@/lib/http/action-result";

export async function approveAppAction() {
  return runAction(() => approveAppConfirmation());
}

export async function denyAppAction() {
  return runAction(() => denyAppConfirmation());
}
