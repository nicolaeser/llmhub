"use server";

import { runAction } from "@/lib/http/action-result";
import { setBuilderModel } from "@/lib/mcp/builder";
import {
  saveServerInstallation,
  saveServerPermissions,
  saveServerTemplate,
} from "@/lib/mcp/catalog-console";
import {
  disconnectInstallationOAuth,
  disconnectMcpOAuth,
  startInstallationOAuth,
  startMcpOAuth,
} from "@/lib/mcp/server-oauth";
import {
  loadOAuthAdmin,
  revokeGrantAsAdmin,
  revokeOAuthClient,
  saveOAuthSettings,
  setCompanyOAuthApps,
} from "@/lib/oauth/grants";
import { probeMcpServer, refreshMcpServer } from "@/lib/mcp/server-probe";
import {
  createHostedMcpServer,
  createKnowledgeMcpServer,
  createMcpServer,
  createMediaMcpServer,
  deleteMcpServer,
  loadMcpServerList,
  loadMcpTargets,
  saveMcpAssignments,
  setMcpServerEnabled,
  updateKnowledgeMcpServer,
  updateMcpServer,
  updateMediaMcpServer,
} from "@/lib/mcp/servers";
import { testFeatureModel } from "@/lib/models/feature-model-test";

export async function loadMcpServersAction(...args: Parameters<typeof loadMcpServerList>) {
  return runAction(() => loadMcpServerList(...args));
}

export async function createMcpServerAction(...args: Parameters<typeof createMcpServer>) {
  return runAction(() => createMcpServer(...args));
}

export async function updateMcpServerAction(...args: Parameters<typeof updateMcpServer>) {
  return runAction(() => updateMcpServer(...args));
}

export async function setMcpServerEnabledAction(...args: Parameters<typeof setMcpServerEnabled>) {
  return runAction(() => setMcpServerEnabled(...args));
}

export async function deleteMcpServerAction(...args: Parameters<typeof deleteMcpServer>) {
  return runAction(() => deleteMcpServer(...args));
}

export async function probeMcpServerAction(...args: Parameters<typeof probeMcpServer>) {
  return runAction(() => probeMcpServer(...args));
}

export async function refreshMcpServerAction(...args: Parameters<typeof refreshMcpServer>) {
  return runAction(() => refreshMcpServer(...args));
}

export async function startMcpOAuthAction(...args: Parameters<typeof startMcpOAuth>) {
  return runAction(() => startMcpOAuth(...args));
}

export async function disconnectMcpOAuthAction(...args: Parameters<typeof disconnectMcpOAuth>) {
  return runAction(() => disconnectMcpOAuth(...args));
}

export async function loadMcpTargetsAction(...args: Parameters<typeof loadMcpTargets>) {
  return runAction(() => loadMcpTargets(...args));
}

export async function saveMcpAssignmentsAction(...args: Parameters<typeof saveMcpAssignments>) {
  return runAction(() => saveMcpAssignments(...args));
}

export async function setBuilderModelAction(model: string) {
  return runAction(() => setBuilderModel(model));
}

export async function createHostedMcpServerAction(input: unknown) {
  return runAction(() => createHostedMcpServer(input));
}

export async function createMediaMcpServerAction(input: unknown) {
  return runAction(() => createMediaMcpServer(input));
}

export async function updateMediaMcpServerAction(input: { id: string } & Record<string, unknown>) {
  return runAction(() => updateMediaMcpServer(input));
}

export async function createKnowledgeMcpServerAction(input: unknown) {
  return runAction(() => createKnowledgeMcpServer(input));
}

export async function updateKnowledgeMcpServerAction(input: { id: string } & Record<string, unknown>) {
  return runAction(() => updateKnowledgeMcpServer(input));
}

export async function saveMcpPermissionsAction(...args: Parameters<typeof saveServerPermissions>) {
  return runAction(() => saveServerPermissions(...args));
}

export async function setMcpTemplateAction(...args: Parameters<typeof saveServerTemplate>) {
  return runAction(() => saveServerTemplate(...args));
}

export async function saveMcpInstallationAction(...args: Parameters<typeof saveServerInstallation>) {
  return runAction(() => saveServerInstallation(...args));
}

export async function testFeatureModelAction(...args: Parameters<typeof testFeatureModel>) {
  return runAction(() => testFeatureModel(...args));
}

export async function startInstallationOAuthAction(...args: Parameters<typeof startInstallationOAuth>) {
  return runAction(() => startInstallationOAuth(...args));
}

export async function disconnectInstallationOAuthAction(...args: Parameters<typeof disconnectInstallationOAuth>) {
  return runAction(() => disconnectInstallationOAuth(...args));
}

export async function loadOAuthAdminAction(...args: Parameters<typeof loadOAuthAdmin>) {
  return runAction(() => loadOAuthAdmin(...args));
}

export async function revokeOAuthGrantAction(...args: Parameters<typeof revokeGrantAsAdmin>) {
  return runAction(() => revokeGrantAsAdmin(...args));
}

export async function revokeOAuthClientAction(...args: Parameters<typeof revokeOAuthClient>) {
  return runAction(() => revokeOAuthClient(...args));
}

export async function saveOAuthSettingsAction(...args: Parameters<typeof saveOAuthSettings>) {
  return runAction(() => saveOAuthSettings(...args));
}

export async function setCompanyOAuthAppsAction(...args: Parameters<typeof setCompanyOAuthApps>) {
  return runAction(() => setCompanyOAuthApps(...args));
}
