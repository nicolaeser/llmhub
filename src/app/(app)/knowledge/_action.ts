"use server";

import { runAction } from "@/lib/http/action-result";
import { testFeatureModel } from "@/lib/models/feature-model-test";
import {
  createKnowledge,
  createKnowledgeFolder,
  deleteKnowledge,
  deleteKnowledgeFolder,
  deleteKnowledgeSource,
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
