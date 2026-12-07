"use server";

import { grantedPermissions } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { runAction } from "@/lib/http/action-result";
import { loadReplay } from "@/lib/gateway/request-logs/replay";
import { loadApiRef } from "@/lib/keys/api-reference";
import { loadConnectGuide } from "@/lib/keys/connect-guide";
import { loadAliases } from "@/lib/models/aliases";
import { loadPlaygroundKnowledge } from "@/lib/rag/playground-knowledge";
import { createSetupTicket } from "@/lib/tool-setup/tickets";

export async function loadDeveloperTabsAction() {
  return runAction(() =>
    grantedPermissions([
      PERMISSIONS.PLAYGROUND_USE,
      PERMISSIONS.KEYS_READ,
      PERMISSIONS.SETTINGS_READ,
      PERMISSIONS.MCP_READ,
      PERMISSIONS.MCP_CONNECT,
    ]),
  );
}

export async function loadReplayAction(...args: Parameters<typeof loadReplay>) {
  return runAction(() => loadReplay(...args));
}

export async function loadAliasesAction(...args: Parameters<typeof loadAliases>) {
  return runAction(() => loadAliases(...args));
}

export async function loadApiRefAction(...args: Parameters<typeof loadApiRef>) {
  return runAction(() => loadApiRef(...args));
}

export async function loadConnectGuideAction() {
  return runAction(() => loadConnectGuide());
}

export async function loadPlaygroundKnowledgeAction() {
  return runAction(() => loadPlaygroundKnowledge());
}

export async function createSetupTicketAction(...args: Parameters<typeof createSetupTicket>) {
  return runAction(() => createSetupTicket(...args));
}
