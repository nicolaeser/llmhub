"use server";

import { runAction } from "@/lib/http/action-result";
import { testFeatureModel } from "@/lib/models/feature-model-test";
import {
  createKnowledge,
  deleteKnowledge,
  listKnowledgeFiles,
  loadKnowledge,
  removeKnowledgeFile,
  updateKnowledge,
} from "@/lib/rag/knowledge";
import {
  createKnowledgeConnection,
  deleteKnowledgeConnection,
  listKnowledgeConnections,
  startKnowledgeOAuth,
  testKnowledgeConnection,
  updateKnowledgeConnection,
} from "@/lib/rag/sync/connections";
import { browseConnection, createSyncSource, updateSyncSource } from "@/lib/rag/sync/console";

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

export async function listKnowledgeFilesAction(...args: Parameters<typeof listKnowledgeFiles>) {
  return runAction(() => listKnowledgeFiles(...args));
}

export async function removeKnowledgeFileAction(...args: Parameters<typeof removeKnowledgeFile>) {
  return runAction(() => removeKnowledgeFile(...args));
}

export async function testFeatureModelAction(...args: Parameters<typeof testFeatureModel>) {
  return runAction(() => testFeatureModel(...args));
}

export async function listKnowledgeConnectionsAction(...args: Parameters<typeof listKnowledgeConnections>) {
  return runAction(() => listKnowledgeConnections(...args));
}

export async function createKnowledgeConnectionAction(...args: Parameters<typeof createKnowledgeConnection>) {
  return runAction(() => createKnowledgeConnection(...args));
}

export async function updateKnowledgeConnectionAction(...args: Parameters<typeof updateKnowledgeConnection>) {
  return runAction(() => updateKnowledgeConnection(...args));
}

export async function deleteKnowledgeConnectionAction(...args: Parameters<typeof deleteKnowledgeConnection>) {
  return runAction(() => deleteKnowledgeConnection(...args));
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
