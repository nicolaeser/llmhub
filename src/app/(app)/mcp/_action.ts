"use server";

import { runAction } from "@/lib/http/action-result";
import {
  createMcpToken,
  loadMcpTokenKnowledgeBases,
  loadMcpTokenServers,
  loadMcpTokensPage,
  revokeMcpToken,
  rotateMcpToken,
} from "@/lib/mcp/access-tokens";
import { loadKeyMcpAccess, saveKeyMcpAccess } from "@/lib/mcp/key-access";
import { loadMcpCapabilities } from "@/lib/mcp/capabilities";
import { diagnoseAccess } from "@/lib/mcp/diagnose";
import { loadMcpReadiness } from "@/lib/mcp/readiness";
import { setBuilderModel } from "@/lib/mcp/builder";
import {
  changeCredentialMode,
  saveServerInstallation,
  saveServerPermissions,
  saveServerTemplate,
} from "@/lib/mcp/catalog-console";
import {
  disconnectInstallationOAuth,
  disconnectMcpOAuth,
  disconnectPersonalMcpOAuth,
  startInstallationOAuth,
  startMcpOAuth,
  startPersonalMcpOAuth,
} from "@/lib/mcp/server-oauth";
import { deletePersonalMcpCredential, savePersonalMcpCredential } from "@/lib/mcp/personal-credentials";
import { loadConnectedApps, revokeConnectedApp } from "@/lib/oauth/grants";
import { probeMcpServer, refreshMcpServer, testMcpCredential } from "@/lib/mcp/server-probe";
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

export async function changeMcpCredentialModeAction(...args: Parameters<typeof changeCredentialMode>) {
  return runAction(() => changeCredentialMode(...args));
}

export async function testMcpCredentialAction(...args: Parameters<typeof testMcpCredential>) {
  return runAction(() => testMcpCredential(...args));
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

export async function savePersonalMcpCredentialAction(...args: Parameters<typeof savePersonalMcpCredential>) {
  return runAction(() => savePersonalMcpCredential(...args));
}

export async function deletePersonalMcpCredentialAction(...args: Parameters<typeof deletePersonalMcpCredential>) {
  return runAction(() => deletePersonalMcpCredential(...args));
}

export async function startPersonalMcpOAuthAction(...args: Parameters<typeof startPersonalMcpOAuth>) {
  return runAction(() => startPersonalMcpOAuth(...args));
}

export async function disconnectPersonalMcpOAuthAction(...args: Parameters<typeof disconnectPersonalMcpOAuth>) {
  return runAction(() => disconnectPersonalMcpOAuth(...args));
}

export async function loadMcpTabsAction() {
  return runAction(() => loadMcpCapabilities());
}

export async function loadMcpTokensAction() {
  return runAction(() => loadMcpTokensPage());
}

export async function loadMcpTokenServersAction(target: unknown) {
  return runAction(() => loadMcpTokenServers(target));
}

export async function loadMcpTokenKnowledgeBasesAction(target: unknown) {
  return runAction(() => loadMcpTokenKnowledgeBases(target));
}

export async function createMcpTokenAction(input: unknown) {
  return runAction(() => createMcpToken(input));
}

export async function rotateMcpTokenAction(id: string) {
  return runAction(() => rotateMcpToken(id));
}

export async function revokeMcpTokenAction(id: string) {
  return runAction(() => revokeMcpToken(id));
}

export async function loadTokenMcpAccessAction(...args: Parameters<typeof loadKeyMcpAccess>) {
  return runAction(() => loadKeyMcpAccess(...args));
}

export async function saveTokenMcpAccessAction(...args: Parameters<typeof saveKeyMcpAccess>) {
  return runAction(() => saveKeyMcpAccess(...args));
}

export async function loadConnectedAppsAction() {
  return runAction(() => loadConnectedApps());
}

export async function revokeConnectedAppAction(id: string) {
  return runAction(() => revokeConnectedApp(id));
}

export async function diagnoseMcpAccessAction(input: unknown) {
  return runAction(() => diagnoseAccess(input));
}

export async function mcpReadinessAction(input?: unknown) {
  return runAction(() => loadMcpReadiness(input));
}
