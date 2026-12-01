"use server";

import { runAction } from "@/lib/http/action-result";
import { testFeatureModel } from "@/lib/models/feature-model-test";
import {
  createKnowledge,
  createKnowledgeFolder,
  deleteKnowledge,
  deleteKnowledgeFolder,
  deleteKnowledgeSource,
  listKnowledgeModels,
  loadKnowledge,
  loadKnowledgeAccess,
  loadKnowledgeActivity,
  loadKnowledgeStore,
  moveKnowledgeDocuments,
  moveKnowledgeFolder,
  readKnowledgeText,
  removeKnowledgeDocuments,
  removeKnowledgeFile,
  renameKnowledgeFolder,
  runKnowledgeSource,
  saveKnowledgeText,
  updateKnowledge,
  updateKnowledgePolicy,
  updateKnowledgeSettings,
} from "@/lib/rag/knowledge";
import { createCrawlSource, previewCrawlSource, updateCrawlSource } from "@/lib/rag/crawl/console";
import {
  createKnowledgeConnection,
  deleteKnowledgeConnection,
  disconnectKnowledgeConnection,
  listKnowledgeConnections,
  selectKnowledgeConnectionSite,
  startKnowledgeOAuth,
  testKnowledgeConnection,
  updateKnowledgeConnection,
} from "@/lib/rag/sync/connections";
import { browseConnection, createSyncSource, updateSyncSource } from "@/lib/rag/sync/console";

export async function listKnowledgeModelsAction() {
  return runAction(() => listKnowledgeModels());
}

export async function loadKnowledgeAction(...args: Parameters<typeof loadKnowledge>) {
  return runAction(() => loadKnowledge(...args));
}

export async function createKnowledgeAction(...args: Parameters<typeof createKnowledge>) {
  return runAction(() => createKnowledge(...args));
}

export async function updateKnowledgeAction(...args: Parameters<typeof updateKnowledge>) {
  return runAction(() => updateKnowledge(...args));
}

export async function deleteKnowledgeAction(...args: Parameters<typeof deleteKnowledge>) {
  return runAction(() => deleteKnowledge(...args));
}

export async function removeKnowledgeFileAction(...args: Parameters<typeof removeKnowledgeFile>) {
  return runAction(() => removeKnowledgeFile(...args));
}

export async function testFeatureModelAction(...args: Parameters<typeof testFeatureModel>) {
  return runAction(() => testFeatureModel(...args));
}

export async function loadKnowledgeStoreAction(...args: Parameters<typeof loadKnowledgeStore>) {
  return runAction(() => loadKnowledgeStore(...args));
}

export async function loadKnowledgeActivityAction(...args: Parameters<typeof loadKnowledgeActivity>) {
  return runAction(() => loadKnowledgeActivity(...args));
}

export async function removeKnowledgeDocumentsAction(...args: Parameters<typeof removeKnowledgeDocuments>) {
  return runAction(() => removeKnowledgeDocuments(...args));
}

export async function moveKnowledgeDocumentsAction(...args: Parameters<typeof moveKnowledgeDocuments>) {
  return runAction(() => moveKnowledgeDocuments(...args));
}

export async function createKnowledgeFolderAction(...args: Parameters<typeof createKnowledgeFolder>) {
  return runAction(() => createKnowledgeFolder(...args));
}

export async function renameKnowledgeFolderAction(...args: Parameters<typeof renameKnowledgeFolder>) {
  return runAction(() => renameKnowledgeFolder(...args));
}

export async function moveKnowledgeFolderAction(...args: Parameters<typeof moveKnowledgeFolder>) {
  return runAction(() => moveKnowledgeFolder(...args));
}

export async function deleteKnowledgeFolderAction(...args: Parameters<typeof deleteKnowledgeFolder>) {
  return runAction(() => deleteKnowledgeFolder(...args));
}

export async function readKnowledgeTextAction(...args: Parameters<typeof readKnowledgeText>) {
  return runAction(() => readKnowledgeText(...args));
}

export async function saveKnowledgeTextAction(...args: Parameters<typeof saveKnowledgeText>) {
  return runAction(() => saveKnowledgeText(...args));
}

export async function runKnowledgeSourceAction(...args: Parameters<typeof runKnowledgeSource>) {
  return runAction(() => runKnowledgeSource(...args));
}

export async function deleteKnowledgeSourceAction(...args: Parameters<typeof deleteKnowledgeSource>) {
  return runAction(() => deleteKnowledgeSource(...args));
}

export async function loadKnowledgeAccessAction(...args: Parameters<typeof loadKnowledgeAccess>) {
  return runAction(() => loadKnowledgeAccess(...args));
}

export async function updateKnowledgeSettingsAction(...args: Parameters<typeof updateKnowledgeSettings>) {
  return runAction(() => updateKnowledgeSettings(...args));
}

export async function updateKnowledgePolicyAction(...args: Parameters<typeof updateKnowledgePolicy>) {
  return runAction(() => updateKnowledgePolicy(...args));
}

export async function createCrawlSourceAction(...args: Parameters<typeof createCrawlSource>) {
  return runAction(() => createCrawlSource(...args));
}

export async function updateCrawlSourceAction(...args: Parameters<typeof updateCrawlSource>) {
  return runAction(() => updateCrawlSource(...args));
}

export async function previewCrawlSourceAction(...args: Parameters<typeof previewCrawlSource>) {
  return runAction(() => previewCrawlSource(...args));
}

export async function listKnowledgeConnectionsAction(...args: Parameters<typeof listKnowledgeConnections>) {
  return runAction(() => listKnowledgeConnections(...args));
}

export async function createKnowledgeConnectionAction(...args: Parameters<typeof createKnowledgeConnection>) {
  return runAction(() => createKnowledgeConnection(...args));
}

export async function updateKnowledgeConnectionAction(input: unknown) {
  return runAction(() => updateKnowledgeConnection(input));
}

export async function deleteKnowledgeConnectionAction(id: unknown) {
  return runAction(() => deleteKnowledgeConnection(id));
}

export async function disconnectKnowledgeConnectionAction(id: unknown) {
  return runAction(() => disconnectKnowledgeConnection(id));
}

export async function selectKnowledgeConnectionSiteAction(input: unknown) {
  return runAction(() => selectKnowledgeConnectionSite(input));
}

export async function testKnowledgeConnectionAction(...args: Parameters<typeof testKnowledgeConnection>) {
  return runAction(() => testKnowledgeConnection(...args));
}

export async function startKnowledgeOAuthAction(...args: Parameters<typeof startKnowledgeOAuth>) {
  return runAction(() => startKnowledgeOAuth(...args));
}

export async function browseKnowledgeConnectionAction(...args: Parameters<typeof browseConnection>) {
  return runAction(() => browseConnection(...args));
}

export async function createSyncSourceAction(...args: Parameters<typeof createSyncSource>) {
  return runAction(() => createSyncSource(...args));
}

export async function updateSyncSourceAction(...args: Parameters<typeof updateSyncSource>) {
  return runAction(() => updateSyncSource(...args));
}
